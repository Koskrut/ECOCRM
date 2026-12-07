import { sanitizeMetaError } from "./meta-audience.normalize";
import { buildAudienceSegments, type AudienceSource } from "./meta-audience.segments";
import {
  AUDIENCE_CATALOG,
  AUDIENCE_KEYS,
  SMALL_AUDIENCE_LIMIT,
  type StoredMetaAudiences,
} from "./meta-audience.types";
import { uploadableAudiencePeople, type MetaAudienceGraph } from "./meta-audience.graph";

/** A rates outage makes every non-UAH buyer look valueless. Replacing the list would delete them. */
export function shouldKeepValueBasedAudience(input: {
  valueBased: boolean;
  ratesAvailable: boolean;
  crmCount: number;
  uploadCount: number;
}): boolean {
  return input.valueBased && !input.ratesAvailable && input.crmCount > input.uploadCount;
}

export async function executeMetaAudienceSync(input: {
  stored: StoredMetaAudiences;
  source: Omit<AudienceSource, "lapsedDays" | "seedWindowDays">;
  version: string;
  graph: MetaAudienceGraph;
  persist: (next: StoredMetaAudiences) => Promise<void>;
}): Promise<StoredMetaAudiences> {
  const stored: StoredMetaAudiences = {
    ...input.stored,
    audiences: {
      buyers_12m: { ...input.stored.audiences.buyers_12m },
      buyers_all: { ...input.stored.audiences.buyers_all },
      buyers_lapsed: { ...input.stored.audiences.buyers_lapsed },
      leads_no_order: { ...input.stored.audiences.leads_no_order },
    },
  };
  const built = buildAudienceSegments({
    ...input.source,
    lapsedDays: stored.lapsedDays,
    seedWindowDays: stored.seedWindowDays,
  });

  for (const key of AUDIENCE_KEYS) {
    const state = stored.audiences[key];
    const people = built[key].people;
    const catalog = AUDIENCE_CATALOG[key];
    try {
      if (!state.audienceId) {
        state.audienceId = await input.graph.createAudience({
          adAccountId: stored.adAccountId || "",
          accessToken: stored.accessToken || "",
          version: input.version,
          name: catalog.name,
          description: catalog.description,
          valueBased: catalog.valueBased,
        });
        await input.persist(stored);
      }
      const uploadPeople = uploadableAudiencePeople(people, catalog.valueBased);
      state.crmCount = people.length;
      state.syncedAt = input.source.now.toISOString();
      state.error = null;
      if (
        shouldKeepValueBasedAudience({
          valueBased: catalog.valueBased,
          ratesAvailable: input.source.rates != null,
          crmCount: people.length,
          uploadCount: uploadPeople.length,
        })
      ) {
        state.status = "error";
        state.error = "Немає курсів валют, value-based список у Meta не замінено";
        state.warning = null;
        await input.persist(stored);
        continue;
      }
      if (uploadPeople.length === 0) {
        state.status = people.length === 0 ? "empty" : "ok";
        state.metaReceived = people.length === 0 ? null : 0;
        state.warning = null;
        if (people.length > 0) {
          state.error = "Немає числового LOOKALIKE_VALUE, список у Meta не замінено";
        }
        await input.persist(stored);
        continue;
      }
      state.metaReceived = await input.graph.replaceUsers({
        audienceId: state.audienceId,
        accessToken: stored.accessToken || "",
        version: input.version,
        people: uploadPeople,
        valueBased: catalog.valueBased,
      });
      state.status = "ok";
      state.warning = uploadPeople.length < SMALL_AUDIENCE_LIMIT ? "small" : null;
      await input.persist(stored);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.status = "error";
      state.crmCount = people.length;
      state.error = sanitizeMetaError(message, stored.accessToken);
      state.warning = null;
      state.syncedAt = input.source.now.toISOString();
      await input.persist(stored);
    }
  }
  return stored;
}

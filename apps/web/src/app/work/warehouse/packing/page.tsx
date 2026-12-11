"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  planningApi,
  type PackingList,
  type PackingOpenLine,
} from "@/lib/api/resources/planning";
import { productsApi } from "@/lib/api/resources/products";
import { strings } from "@/locales";

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleDateString("uk-UA");
  } catch {
    return "—";
  }
}

function normalizeSku(value: string): string {
  return value.trim().toLowerCase();
}

export default function WarehousePackingPage() {
  const t = strings.warehousePacking;
  const [lines, setLines] = useState<PackingOpenLine[]>([]);
  const [lists, setLists] = useState<PackingList[]>([]);
  const [skuInput, setSkuInput] = useState("");
  const [qtyInput, setQtyInput] = useState("1");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [outsideKit, setOutsideKit] = useState<{ sku: string; name: string } | null>(null);
  const [checkingOutside, setCheckingOutside] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [openLines, allLists] = await Promise.all([
        planningApi.listOpenPackingLines(),
        planningApi.listPackingLists(40),
      ]);
      setLines(openLines);
      setLists(allLists.filter((l) => l.status === "APPROVED" || l.status === "DONE"));
    } catch (e) {
      setError(e instanceof Error ? e.message : t.loadError);
    } finally {
      setLoading(false);
    }
  }, [t.loadError]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 3000);
    return () => window.clearTimeout(id);
  }, [toast]);

  const query = skuInput.trim();
  const queryNorm = normalizeSku(query);

  const suggestions = useMemo(() => {
    if (!queryNorm) return [];
    return lines
      .filter((l) => l.listStatus === "APPROVED")
      .filter((l) => {
        const sku = normalizeSku(l.kitProduct.sku);
        const name = l.kitProduct.name.toLowerCase();
        return sku.includes(queryNorm) || name.includes(queryNorm);
      })
      .slice(0, 12);
  }, [lines, queryNorm]);

  const exactInLists = useMemo(() => {
    if (!queryNorm) return false;
    return lines.some(
      (l) => l.listStatus === "APPROVED" && normalizeSku(l.kitProduct.sku) === queryNorm,
    );
  }, [lines, queryNorm]);

  useEffect(() => {
    setOutsideKit(null);
    if (!queryNorm || exactInLists) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        setCheckingOutside(true);
        try {
          const res = await productsApi.listByKinds({
            kinds: ["KIT"],
            search: query,
            page: 1,
            pageSize: 20,
          });
          if (cancelled) return;
          const hit = (res.items ?? []).find(
            (p) => normalizeSku(p.sku) === queryNorm,
          );
          setOutsideKit(hit ? { sku: hit.sku, name: hit.name } : null);
        } catch {
          if (!cancelled) setOutsideKit(null);
        } finally {
          if (!cancelled) setCheckingOutside(false);
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, queryNorm, exactInLists]);

  const receive = async (sku: string) => {
    const qty = Math.max(0, Math.floor(Number(qtyInput) || 0));
    if (!sku.trim() || qty <= 0) {
      setError(t.saveError);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await planningApi.receivePackingBySku(sku.trim(), qty);
      setToast(t.receivedToast(result.sku, result.qty));
      setSkuInput("");
      setQtyInput("1");
      setOutsideKit(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : t.saveError);
    } finally {
      setBusy(false);
    }
  };

  const onMarkDone = async (listId: string) => {
    setBusy(true);
    setError(null);
    try {
      await planningApi.markPackingDone(listId);
      setToast(t.saved);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : t.saveError);
    } finally {
      setBusy(false);
    }
  };

  const approvedLists = useMemo(
    () => lists.filter((l) => l.status === "APPROVED"),
    [lists],
  );

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4 md:p-6">
      <div>
        <h1 className="text-xl font-semibold text-zinc-900">{t.title}</h1>
        <p className="mt-1 text-sm text-zinc-500">{t.hint}</p>
      </div>

      {toast ? <p className="text-sm text-emerald-800">{toast}</p> : null}
      {error ? (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      ) : null}

      <section className="rounded-xl border border-zinc-200 bg-white p-4 space-y-3">
        <div>
          <h2 className="text-base font-semibold text-zinc-900">{t.receiveSection}</h2>
          <p className="mt-0.5 text-xs text-zinc-500">{t.receiveHint}</p>
        </div>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void receive(skuInput);
          }}
        >
          <label className="flex min-w-[10rem] flex-1 flex-col gap-1 text-sm">
            <span className="text-zinc-600">{t.skuLabel}</span>
            <input
              value={skuInput}
              onChange={(e) => setSkuInput(e.target.value)}
              disabled={busy}
              autoComplete="off"
              className="rounded-lg border border-zinc-200 px-3 py-2 font-mono text-sm"
              placeholder="01-100"
            />
          </label>
          <label className="flex w-28 flex-col gap-1 text-sm">
            <span className="text-zinc-600">{t.qtyLabel}</span>
            <input
              type="number"
              min={1}
              step={1}
              value={qtyInput}
              onChange={(e) => setQtyInput(e.target.value)}
              disabled={busy}
              className="rounded-lg border border-zinc-200 px-3 py-2 tabular-nums"
            />
          </label>
          <button
            type="submit"
            disabled={busy || !query || Number(qtyInput) <= 0}
            className="rounded-lg bg-cyan-600 px-4 py-2 text-sm font-medium text-white hover:bg-cyan-700 disabled:opacity-50"
          >
            {t.receive}
          </button>
        </form>

        {queryNorm ? (
          <div className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              {t.suggestions}
            </p>
            {suggestions.length > 0 ? (
              <ul className="divide-y divide-zinc-100 rounded-lg border border-zinc-200">
                {suggestions.map((line) => {
                  const exact = normalizeSku(line.kitProduct.sku) === queryNorm;
                  return (
                    <li key={line.id}>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setSkuInput(line.kitProduct.sku)}
                        className={`flex w-full items-start justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-zinc-50 ${
                          exact ? "bg-amber-50" : ""
                        }`}
                      >
                        <span>
                          <span className="font-mono font-medium text-zinc-900">
                            {line.kitProduct.sku}
                          </span>
                          <span className="mt-0.5 block text-xs text-zinc-500">
                            {line.kitProduct.name}
                          </span>
                        </span>
                        <span className="shrink-0 text-right text-xs text-zinc-600">
                          <span className="block tabular-nums">
                            {t.progress(line.qtyPacked, line.qtyApproved)}
                          </span>
                          <span className="block text-zinc-400">
                            {formatDate(line.cycleStart)} – {formatDate(line.cycleEnd)}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : checkingOutside ? (
              <p className="text-sm text-zinc-500">{strings.common.loading}</p>
            ) : outsideKit ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm">
                <div>
                  <p className="text-amber-900">{t.noMatchInLists}</p>
                  <p className="font-mono text-amber-950">
                    {outsideKit.sku} · {outsideKit.name}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy || Number(qtyInput) <= 0}
                  onClick={() => void receive(outsideKit.sku)}
                  className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-sm text-amber-950 disabled:opacity-50"
                >
                  {t.addOutside}
                </button>
              </div>
            ) : (
              <p className="text-sm text-zinc-500">{t.kitNotFound}</p>
            )}
          </div>
        ) : null}
      </section>

      {loading ? (
        <p className="text-sm text-zinc-500">{strings.common.loading}</p>
      ) : lines.length === 0 && approvedLists.length === 0 ? (
        <p className="text-sm text-zinc-500">{t.empty}</p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[220px_1fr]">
          <aside className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              {t.backToLists}
            </p>
            <ul className="space-y-1">
              {lists.map((list) => (
                <li
                  key={list.id}
                  className="rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm"
                >
                  <span className="block font-medium text-zinc-900">
                    {formatDate(list.cycleStart)} – {formatDate(list.cycleEnd)}
                  </span>
                  <span className="mt-0.5 block text-xs text-zinc-500">
                    {list.status === "DONE" ? t.statusDone : t.statusApproved}
                    {list._count?.lines != null ? ` · ${list._count.lines}` : ""}
                  </span>
                  {list.status === "APPROVED" ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onMarkDone(list.id)}
                      className="mt-2 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-1 text-xs text-emerald-900 disabled:opacity-50"
                    >
                      {t.markDone}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </aside>

          <section className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              {t.allLines}
            </p>
            <div className="overflow-x-auto rounded-xl border border-zinc-200">
              <table className="min-w-full text-sm">
                <thead className="bg-zinc-50 text-left text-xs uppercase tracking-wide text-zinc-500">
                  <tr>
                    <th className="px-3 py-2 font-medium">{t.colKit}</th>
                    <th className="px-3 py-2 font-medium">{t.colPlan}</th>
                    <th className="px-3 py-2 font-medium">{t.colPacked}</th>
                    <th className="px-3 py-2 font-medium">{t.colList}</th>
                    <th className="px-3 py-2 font-medium">{t.colDue}</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((line) => {
                    const highlight =
                      queryNorm.length > 0 &&
                      (normalizeSku(line.kitProduct.sku).includes(queryNorm) ||
                        line.kitProduct.name.toLowerCase().includes(queryNorm));
                    const exact =
                      queryNorm.length > 0 &&
                      normalizeSku(line.kitProduct.sku) === queryNorm;
                    const done = line.qtyPacked >= line.qtyApproved && line.qtyApproved > 0;
                    return (
                      <tr
                        key={line.id}
                        className={`border-t border-zinc-100 ${
                          exact
                            ? "bg-amber-50"
                            : highlight
                              ? "bg-sky-50/70"
                              : done
                                ? "bg-emerald-50/40"
                                : ""
                        }`}
                      >
                        <td className="px-3 py-2">
                          <button
                            type="button"
                            className="text-left"
                            onClick={() => setSkuInput(line.kitProduct.sku)}
                          >
                            <span className="block font-mono font-medium text-zinc-900">
                              {line.kitProduct.sku}
                            </span>
                            <span className="block text-xs text-zinc-500">
                              {line.kitProduct.name}
                            </span>
                          </button>
                        </td>
                        <td className="px-3 py-2 tabular-nums">{line.qtyApproved}</td>
                        <td className="px-3 py-2 tabular-nums">{line.qtyPacked}</td>
                        <td className="px-3 py-2 text-xs text-zinc-600">
                          <span className="block">
                            {formatDate(line.cycleStart)} – {formatDate(line.cycleEnd)}
                          </span>
                          <span className="text-zinc-400">
                            {line.listStatus === "DONE" ? t.statusDone : t.statusApproved}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-zinc-600">
                          {formatDate(line.dueAt ?? line.cycleEnd)}
                        </td>
                      </tr>
                    );
                  })}
                  {lines.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-zinc-500">
                        {t.empty}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

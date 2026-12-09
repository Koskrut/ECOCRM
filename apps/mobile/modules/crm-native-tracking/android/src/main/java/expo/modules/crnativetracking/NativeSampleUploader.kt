package expo.modules.crnativetracking

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import kotlin.math.min
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Upload pending Room samples to POST /field/shifts/:id/samples WITHOUT JS.
 * B3 confirmed when response has created>0 or duplicate>0.
 * WorkManager [TrackingFlushWorker] is fallback when inline flush fails.
 *
 * Rejected batches (geo/accuracy/dedup) must leave Room — same as JS flush drops the batch
 * on HTTP 200 even when created=0, or uploads would retry the same poison forever.
 */
class NativeSampleUploader(private val context: Context) {
  companion object {
    private const val TAG = "CrmNativeTracking"
    private val flushMutex = Mutex()
  }

  private val db = TrackingDatabase.get(context)
  private val state = TrackingStateStore(context)

  /**
   * Heartbeat-only POST /field/shifts/:id/tracking-telemetry — no samples required.
   * Keeps nativeLastSeenAt fresh while standing still (Doze may stop Fused fixes).
   */
  suspend fun postTelemetryHeartbeat(shiftId: String, stationaryNoFix: Boolean = false): Boolean {
    val snap = state.snapshot()
    val apiBase = snap["apiBaseUrl"]
    val token = snap["authToken"]
    if (apiBase.isNullOrBlank() || token.isNullOrBlank() || shiftId.isBlank()) {
      Log.w(TAG, "postTelemetryHeartbeat skipped: missing auth/api/shift")
      return false
    }
    val nowIso = TrackingHealthEvaluator.nowIso()
    val healthState =
      TrackingHealthEvaluator(context).evaluate()["trackingHealthState"] as? String
        ?: "TRACKING_HEALTHY"
    val deviceId = state.getDeviceId()
    val body =
      JSONObject().apply {
        put("nativeLastSeenAt", nowIso)
        val lastGps = snap["lastGpsCapturedAt"]
        if (!lastGps.isNullOrBlank()) put("lastGpsCapturedAt", lastGps)
        put("trackingHealthState", healthState)
        put("deviceId", deviceId)
        if (stationaryNoFix) put("stationaryNoFix", true)
      }
    return try {
      val conn =
        (URL("$apiBase/field/shifts/$shiftId/tracking-telemetry").openConnection() as HttpURLConnection).apply {
          requestMethod = "POST"
          setRequestProperty("Content-Type", "application/json")
          setRequestProperty("Authorization", "Bearer $token")
          doOutput = true
          connectTimeout = 15_000
          readTimeout = 15_000
        }
      conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
      val code = conn.responseCode
      if (code in 200..299) {
        state.setNativeLastSeen(nowIso)
        Log.i(
          TAG,
          "telemetry heartbeat ok shift=$shiftId stationaryNoFix=$stationaryNoFix",
        )
        true
      } else {
        if (code == 401 || code == 403) {
          state.setAuthRequired(true)
        }
        Log.w(TAG, "telemetry heartbeat HTTP $code shift=$shiftId")
        false
      }
    } catch (e: Exception) {
      Log.w(TAG, "telemetry heartbeat failed shift=$shiftId: ${e.message}")
      false
    }
  }

  suspend fun flushPending(reason: String = "watchdog"): Int {
    return flushMutex.withLock {
      val nowIso = TrackingHealthEvaluator.nowIso()
      db.sampleDao().restoreInFlight()
      val batch = db.sampleDao().pendingReady(nowIso)
      if (batch.isEmpty()) return@withLock 0
      val sampleIds = batch.map { it.sampleId }
      db.sampleDao().markInFlight(sampleIds)

      val grouped = batch.groupBy { it.shiftId }
      var uploaded = 0

      val deviceId = state.getDeviceId()
      val healthState =
        TrackingHealthEvaluator(context).evaluate()["trackingHealthState"] as? String
          ?: "TRACKING_HEALTHY"
      val snap = state.snapshot()
      val apiBase = snap["apiBaseUrl"]
      val token = snap["authToken"]
      if (apiBase.isNullOrBlank() || token.isNullOrBlank()) {
        Log.w(TAG, "flushPending skipped: missing auth/api credentials in DataStore")
        db.sampleDao().restorePending(sampleIds)
        TrackingFlushWorker.schedule(context)
        return@withLock 0
      }

      for ((shiftId, items) in grouped) {
      val batchId = UUID.randomUUID().toString()
      val payload = JSONObject().apply {
        put(
          "items",
          JSONArray().apply {
            for (sample in items) {
              val sampleSource = if (sample.attemptCount > 0) "retry_flush" else "replay_buffer"
              put(
                JSONObject().apply {
                  put("sampleId", sample.sampleId)
                  put("deviceId", deviceId)
                  put("lat", sample.lat)
                  put("lng", sample.lng)
                  put("accuracyM", sample.accuracyM)
                  put("clientRecordedAt", sample.clientRecordedAt)
                  put("source", "native_android")
                  put("sampleSource", sampleSource)
                  put("attempt", sample.attemptCount + 1)
                },
              )
            }
          },
        )
        put("batchId", batchId)
        put("reason", reason)
        put(
          "telemetry",
          JSONObject().apply {
            put("nativeLastSeenAt", nowIso)
            put("lastGpsCapturedAt", snap["lastGpsCapturedAt"])
            put("trackingHealthState", healthState)
            put("deviceId", deviceId)
            DeviceTelemetry.addTo(context, this)
          },
        )
      }
      val sampleIds = items.map { it.sampleId }
      val head = sampleIds.take(5).joinToString(",")
      val tail = if (sampleIds.size > 10) sampleIds.takeLast(5).joinToString(",") else ""
      Log.i(
        TAG,
        "flush batch=$batchId shift=$shiftId count=${items.size} reason=$reason head=$head" +
          if (tail.isNotBlank()) " tail=$tail" else "",
      )
      for (sample in items) {
        val sampleSource = if (sample.attemptCount > 0) "retry_flush" else "replay_buffer"
        Log.i(
          TAG,
          "sample sampleId=${sample.sampleId} shiftId=$shiftId deviceId=$deviceId " +
            "clientRecordedAt=${sample.clientRecordedAt} lat=${sample.lat} lng=${sample.lng} " +
            "accuracy=${sample.accuracyM} source=$sampleSource batchId=$batchId attempt=${sample.attemptCount + 1}",
        )
      }

      val result = postSamples(apiBase, token, shiftId, payload.toString())
        when {
          result.httpCode in 200..299 -> {
          state.setLastFlushAt(nowIso)
          if (result.ghostDuplicate) {
            for (sample in items) {
              val freshId = java.util.UUID.randomUUID().toString()
              db.sampleDao().reissueSampleId(sample.sampleId, freshId)
            }
            Log.w(TAG, "flush ghostDuplicate — reissued sampleIds shift=$shiftId")
            TrackingFlushWorker.schedule(context)
          } else {
            dropBatch(items)
            uploaded += result.created + result.duplicate
            if (result.created > 0 || result.duplicate > 0) {
              state.setLastServerAcceptAt(nowIso)
              state.setNativeLastSeen(nowIso)
              state.recordRecoveryEvent("ACCEPT_RECEIVED")
              state.recordRecoveryEvent("RECOVERY_CONFIRMED")
            } else if (result.rejected > 0) {
              state.recordRejectReasons(result.rejectReasons)
              Log.i(
                TAG,
                "flush dropped rejected batch shift=$shiftId rejected=${result.rejected} reasons=${result.rejectReasons}",
              )
            }
          }
          if (result.shiftClosed) {
            Log.i(TAG, "flush shiftClosed — stopping FGS shift=$shiftId")
            LocationForegroundService.markStopped()
            context.stopService(android.content.Intent(context, LocationForegroundService::class.java))
            state.clearActiveShift()
            TrackingFlushWorker.schedule(context, 5)
          }
        }
          result.discardBatch -> {
            dropBatch(items)
            state.setLastFlushAt(nowIso)
            Log.w(TAG, "flush discarded batch HTTP ${result.httpCode} shift=$shiftId code=${result.errorCode}")
          }
          result.retryable -> {
            val backoffMs = min(300_000L, 5_000L * (items.first().attemptCount + 1))
            val nextRetry = TrackingHealthEvaluator.futureIso(backoffMs)
            for (sample in items) {
              db.sampleDao().markRetry(sample.sampleId, nextRetry)
            }
            TrackingFlushWorker.schedule(context)
          }
          else -> {
            db.sampleDao().restorePending(items.map { it.sampleId })
            if (result.authBlocked) {
              state.setAuthRequired(true)
              Log.w(TAG, "flush auth HTTP ${result.httpCode} shift=$shiftId (batch kept, waiting for JS refresh)")
            } else {
              Log.w(TAG, "flush blocked HTTP ${result.httpCode} shift=$shiftId (batch kept)")
            }
            TrackingFlushWorker.schedule(context)
          }
        }
      }

      return@withLock uploaded
    }
  }

  private suspend fun dropBatch(items: List<TrackingSampleEntity>) {
    for (sample in items) {
      db.sampleDao().markUploaded(sample.sampleId)
    }
  }

  private data class UploadResult(
    val created: Int,
    val duplicate: Int,
    val rejected: Int,
    val rejectReasons: String?,
    val httpCode: Int,
    val ghostDuplicate: Boolean = false,
    val shiftClosed: Boolean = false,
    val errorCode: String = "",
  ) {
    val retryable: Boolean
      get() = httpCode >= 500 || httpCode == 408 || httpCode == 429 || httpCode <= 0

    val discardBatch: Boolean
      get() =
        httpCode == 404 ||
          errorCode == "SHIFT_GONE" ||
          (httpCode == 400 && (errorCode == "SHIFT_GONE" || errorCode == "TRACKING_DISABLED"))

    val authBlocked: Boolean
      get() = httpCode == 401 || httpCode == 403
  }

  private fun postSamples(
    apiBase: String,
    token: String,
    shiftId: String,
    body: String,
  ): UploadResult {
    return try {
      val conn =
        (URL("$apiBase/field/shifts/$shiftId/samples").openConnection() as HttpURLConnection).apply {
          requestMethod = "POST"
          setRequestProperty("Content-Type", "application/json")
          setRequestProperty("Authorization", "Bearer $token")
          doOutput = true
          connectTimeout = 25_000
          readTimeout = 25_000
        }
      conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
      val code = conn.responseCode
      val text =
        (if (code in 200..299) conn.inputStream else conn.errorStream)
          ?.bufferedReader()?.readText() ?: ""
      val json = try {
        if (text.isNotBlank()) JSONObject(text) else JSONObject()
      } catch (_: Exception) {
        JSONObject()
      }
      if (code !in 200..299) {
        Log.w(TAG, "upload HTTP $code for shift=$shiftId")
        return UploadResult(
          created = 0,
          duplicate = 0,
          rejected = 0,
          rejectReasons = null,
          httpCode = code,
          shiftClosed = json.optBoolean("shiftClosed", false),
          errorCode = json.optString("code", ""),
        )
      }
      val reasons = json.optJSONObject("rejectReasons")
      return UploadResult(
        created = json.optInt("created", 0),
        duplicate = json.optInt("duplicate", 0),
        rejected = json.optInt("rejected", 0),
        rejectReasons = reasons?.toString(),
        httpCode = code,
        ghostDuplicate = json.optBoolean("ghostDuplicate", false),
        shiftClosed = json.optBoolean("shiftClosed", false),
        errorCode = json.optString("code", ""),
      )
    } catch (e: Exception) {
      Log.w(TAG, "upload failed for shift=$shiftId: ${e.message}")
      UploadResult(0, 0, 0, null, 0)
    }
  }
}

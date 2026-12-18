/**
 * Push notifications in "Your account": turn them on for this browser or installed app, see the
 * other devices that get them, remove one, and send a test push. The events are the owner
 * notifications in Settings → Notifications (src/server/notifications/push.ts).
 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { currentPushSubscription, deviceLabel, pushSupport, subscribeToPush } from "../lib/pwa";
import { useToast } from "./toast";

type Device = {
  id: string;
  endpoint: string;
  deviceLabel: string | null;
  service: string;
  createdAt: string;
  lastSuccessAt: string | null;
  lastError: string | null;
};
type PushStatus = { publicKey: string; receivesEvents: boolean; subscriptions: Device[] };
type TestResult = {
  ok: boolean;
  results: Array<{ id: string; ok: boolean; removed: boolean; error: string | null }>;
};

const STATUS_KEY = ["push-status"] as const;

const UNSUPPORTED: Record<string, string> = {
  unsupported: "This browser can't get push notifications.",
  insecure: "Push notifications need the app to be opened over https.",
  "ios-not-installed":
    "On iPhone and iPad, add Freshbos to your Home Screen first (Share → Add to Home Screen), then open it from there and turn notifications on.",
};

export function PushSettings() {
  const toast = useToast();
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => apiGet<PushStatus>("/api/auth/push"),
  });
  const support = pushSupport();
  const [thisEndpoint, setThisEndpoint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void currentPushSubscription().then((sub) => setThisEndpoint(sub?.endpoint ?? null));
  }, []);

  const devices = status.data?.subscriptions ?? [];
  const thisDevice = devices.find((d) => d.endpoint === thisEndpoint) ?? null;

  const run = async (task: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await task();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      await qc.invalidateQueries({ queryKey: STATUS_KEY });
    }
  };

  const turnOn = () =>
    run(async () => {
      if (!status.data) throw new Error("Push notifications aren't available right now.");
      const json = await subscribeToPush(status.data.publicKey);
      await apiSend("/api/auth/push", "POST", {
        endpoint: json.endpoint,
        keys: json.keys,
        deviceLabel: deviceLabel(),
      });
      setThisEndpoint(json.endpoint ?? null);
      toast("Push notifications are on for this device", "success");
    });

  const remove = (device: Device) =>
    run(async () => {
      await apiSend(`/api/auth/push/${encodeURIComponent(device.id)}`, "DELETE");
      if (device.endpoint === thisEndpoint) {
        const sub = await currentPushSubscription();
        await sub?.unsubscribe();
        setThisEndpoint(null);
      }
      toast("Device removed", "success");
    });

  const test = (device?: Device) =>
    run(async () => {
      const res = await apiSend<TestResult>("/api/auth/push/test", "POST", {
        id: device?.id ?? null,
      });
      const failed = res.results.filter((r) => !r.ok);
      if (!failed.length) toast("Test notification sent", "success");
      else
        setError(
          failed.some((r) => r.removed)
            ? "A device no longer accepts notifications and was removed."
            : (failed[0].error ?? "The test notification couldn't be sent."),
        );
    });

  return (
    <div className="modal-body" style={{ borderTop: "1px solid var(--border)" }}>
      <h4 className="modal-section-title">Push notifications</h4>
      <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
        {status.data?.receivesEvents === false
          ? "Get notifications on this phone or computer. Payment and client notifications go to the account owner."
          : "Get a notification on your phone or computer when a client pays, an automatic charge fails, an estimate is accepted, a recurring invoice goes out or a client comments. Choose which in Settings → Notifications."}
      </p>
      {error ? (
        <div className="auth-error" role="alert">
          {error}
        </div>
      ) : null}

      {devices.length ? (
        <ul className="push-devices">
          {devices.map((d) => (
            <li key={d.id}>
              <div style={{ minWidth: 0 }}>
                <strong>{d.deviceLabel || d.service || "Device"}</strong>
                {d.endpoint === thisEndpoint ? (
                  <span className="badge" style={{ marginLeft: 6 }}>
                    This device
                  </span>
                ) : null}
                <div className="muted" style={{ fontSize: 12 }}>
                  {d.lastError
                    ? `Last attempt failed: ${d.lastError}`
                    : d.lastSuccessAt
                      ? `Last notified ${new Date(d.lastSuccessAt).toLocaleString()}`
                      : `Added ${new Date(d.createdAt).toLocaleDateString()}`}
                </div>
              </div>
              <div className="push-device-actions">
                <button type="button" className="btn sm" onClick={() => test(d)} disabled={busy}>
                  Test
                </button>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => remove(d)}
                  disabled={busy}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
        {support.supported ? (
          thisDevice ? null : (
            <button
              type="button"
              className="btn primary"
              onClick={turnOn}
              disabled={busy || !status.data}
            >
              {busy ? "Turning on…" : "Turn on for this device"}
            </button>
          )
        ) : (
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            {UNSUPPORTED[support.reason]}
          </p>
        )}
        {devices.length > 1 ? (
          <button type="button" className="btn" onClick={() => test()} disabled={busy}>
            Test all devices
          </button>
        ) : null}
      </div>
    </div>
  );
}

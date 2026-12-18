// A financial record's audited changes (#171): who created, edited, deleted or restored it, when,
// and each accounting field's value before and after.
import {
  AUDIT_ACTION_LABELS,
  auditFieldLabel,
  formatAuditValue,
} from "../../../shared/audit-changes";
import { formatDate } from "../../lib/format";
import { useRecordChanges } from "./history";

export function RecordChangeHistory({
  resource,
  sourceId,
  version,
}: {
  resource: string;
  sourceId: string;
  /** Changes when the record does (its amount, its updated time): refetches the history. */
  version?: unknown;
}) {
  const changes = useRecordChanges(resource, sourceId, version);
  if (changes.length === 0) return null;
  return (
    <details className="field" data-testid="record-change-history">
      <summary style={{ cursor: "pointer", fontWeight: 600, fontSize: 13 }}>
        Change history ({changes.length})
      </summary>
      <ol style={{ listStyle: "none", padding: 0, margin: "8px 0 0", display: "grid", gap: 10 }}>
        {[...changes].reverse().map((c) => (
          <li
            key={c.id}
            style={{ fontSize: 12.5, borderBottom: "1px solid #eef2f6", paddingBottom: 8 }}
          >
            <div>
              <strong>{AUDIT_ACTION_LABELS[c.action]}</strong> by {c.actor} ·{" "}
              <span style={{ color: "#5a6b7c" }} title={c.timeZone}>
                {formatDate(c.localAt.slice(0, 10))} {c.localAt.slice(11, 16)}
              </span>
            </div>
            {c.action === "update" && c.changes.length === 0 ? (
              <div style={{ color: "#5a6b7c" }}>Saved with no changes</div>
            ) : c.action === "update" || c.action === "restore" || c.action === "delete" ? (
              <ul style={{ margin: "4px 0 0", paddingLeft: 16 }}>
                {c.changes.map((f) => (
                  <li key={f.field}>
                    {auditFieldLabel(f.field)}: {formatAuditValue(f.field, f.from)} →{" "}
                    {formatAuditValue(f.field, f.to)}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ol>
    </details>
  );
}

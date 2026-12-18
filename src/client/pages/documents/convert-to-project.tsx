// Estimates → More Actions → Convert to Project (FreshBooks: pick hourly or flat rate and create
// the project, or assign the estimate to one of the client's projects). Server side:
// convertEstimateToProject in src/server/ops/projects.ts.
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Field, Modal, TextField } from "../../components/form-bits";
import { Select } from "../../components/inputs";
import { useToast } from "../../components/toast";
import { apiSend, errorMessage, useResourceList } from "../../lib/api";
import type { EstimateRow, GenericRow, Raw } from "../../lib/api";

type Mode = "new" | "existing";

/** The title a new project gets: the estimate's description's first line, as the server does. */
function suggestedTitle(est: EstimateRow): string {
  const raw = (est.rawJson ?? {}) as Raw;
  const first = String(est.description ?? raw.description ?? "")
    .split("\n")[0]
    ?.trim();
  return first || `Estimate ${est.estimateNumber ?? est.sourceId}`;
}

export function ConvertToProjectModal({
  estimate,
  onClose,
}: {
  estimate: EstimateRow;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const projects = useResourceList<GenericRow>("projects");
  const clientProjects = (projects.data ?? []).filter(
    (p) =>
      String(p.clientSourceId ?? "") === String(estimate.clientSourceId ?? "") &&
      // Active projects only (not archived or deleted).
      Number((p as unknown as Raw).visibilityState ?? 0) === 0,
  );
  const [mode, setMode] = useState<Mode>("new");
  const [title, setTitle] = useState(() => suggestedTitle(estimate));
  const [projectType, setProjectType] = useState("hourly");
  const [projectId, setProjectId] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (mode === "existing" && !projectId) {
      toast("Choose a project", "error");
      return;
    }
    setBusy(true);
    try {
      const res = await apiSend<{ projectSourceId?: string }>(
        `/api/resources/estimates/${encodeURIComponent(estimate.sourceId)}/actions/convert_to_project`,
        "POST",
        mode === "existing" ? { projectSourceId: projectId } : { title, projectType },
      );
      qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      qc.invalidateQueries({ queryKey: ["resources", "projects"] });
      toast(
        mode === "existing" ? "Estimate added to the project" : "Project created from the estimate",
        "success",
      );
      onClose();
      if (res.projectSourceId) {
        const id = res.projectSourceId;
        navigate({ to: "/projects/$projectId", params: (p) => ({ ...p, projectId: id }) });
      }
    } catch (err) {
      toast(`Couldn't convert the estimate: ${errorMessage(err)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Convert to Project"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={submit}>
            {busy ? "Saving…" : mode === "existing" ? "Assign to Project" : "Create Project"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0, fontSize: 13.5 }}>
        The project is for this estimate's client, and the services on the estimate are added to it.
        The estimate is listed on the project.
      </p>
      {clientProjects.length ? (
        <Field label="Project">
          <Select
            value={mode}
            options={[
              { value: "new", label: "Create a new project" },
              { value: "existing", label: "Add to an existing project" },
            ]}
            onChange={(v) => setMode(v as Mode)}
          />
        </Field>
      ) : null}
      {mode === "existing" ? (
        <Field label="Choose Project">
          <Select
            value={projectId}
            options={[
              { value: "", label: "Choose a project…" },
              ...clientProjects.map((p) => ({
                value: String(p.sourceId),
                label: String(p.title ?? p.sourceId),
              })),
            ]}
            onChange={setProjectId}
          />
        </Field>
      ) : (
        <>
          <TextField label="Project Name" value={title} onChange={setTitle} required />
          <Field label="Project Type">
            <Select
              value={projectType}
              options={[
                { value: "hourly", label: "Hourly: bill the time you track" },
                {
                  value: "flat_rate",
                  label: "Flat Rate: bill the estimate's amount before tax",
                },
              ]}
              onChange={setProjectType}
            />
          </Field>
        </>
      )}
    </Modal>
  );
}

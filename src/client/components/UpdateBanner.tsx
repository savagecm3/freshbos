/**
 * "A new Freshbos release is out" banner for owners and admins (the people who can update).
 * The server checks GitHub at most every 12 hours (GET /api/system/update); dismissing hides
 * the banner until the next release.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpCircle, X } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { apiGet } from "../lib/api";

type UpdateInfo = {
  current: { version: string; commit: string };
  latest: { version: string; url: string; publishedAt: string | null; name: string | null } | null;
  updateAvailable: boolean;
  howToUpdateUrl?: string;
  /** This copy's Update Freshbos pull request and workflow, when the repository is known. */
  updateLinks?: { pullRequest: string; runWorkflow: string } | null;
};

const DISMISS_KEY = "freshbos:update-dismissed";

export function UpdateBanner({ role }: { role: string | undefined }) {
  const canUpdate = role === "owner" || role === "admin";
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const { data } = useQuery({
    queryKey: ["system-update"],
    queryFn: () => apiGet<UpdateInfo>("/api/system/update"),
    enabled: canUpdate,
    staleTime: 12 * 60 * 60 * 1000,
    retry: false,
  });
  if (!canUpdate || !data?.updateAvailable || !data.latest || dismissed === data.latest.version)
    return null;
  const latest = data.latest;
  const dismiss = () => {
    try {
      localStorage.setItem(DISMISS_KEY, latest.version);
    } catch {
      // private mode: dismiss for this page view only
    }
    setDismissed(latest.version);
  };
  return (
    <div className="update-banner" role="status">
      <ArrowUpCircle size={16} aria-hidden="true" />
      <span>
        <strong>
          {APP_NAME} {latest.version}
        </strong>{" "}
        is available. You have {data.current.version}.
      </span>
      <a href={latest.url} target="_blank" rel="noopener noreferrer">
        What&apos;s new
      </a>
      {data.updateLinks ? (
        <>
          <a href={data.updateLinks.pullRequest} target="_blank" rel="noopener noreferrer">
            Open the update pull request
          </a>
          <a href={data.updateLinks.runWorkflow} target="_blank" rel="noopener noreferrer">
            No pull request? Run the update
          </a>
        </>
      ) : null}
      {data.howToUpdateUrl ? (
        <a href={data.howToUpdateUrl} target="_blank" rel="noopener noreferrer">
          How to update
        </a>
      ) : null}
      <button
        type="button"
        className="update-banner-close"
        onClick={dismiss}
        aria-label="Dismiss until the next release"
      >
        <X size={14} />
      </button>
    </div>
  );
}

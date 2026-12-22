import type { FileTranslator } from "../../i18n/messages";
import { hasRole } from "./roles";
import type { Experiment, Role } from "./server-files";

/**
 * Why the place the user is in can't be changed, in the words the
 * badges show: `label` for the editor's file header, `detail` for the
 * experiment header and as a tooltip. There are only these
 * reasons; null when the user can change it.
 */
export interface ReadOnlyReason {
  kind: "archived" | "not-maintainer" | "view-only";
  label: string;
  detail: string;
}

interface Place {
  /** The experiment the user is in, if any. */
  experiment: Experiment | null;
  /** Their role where they are (see resolvePlaceContext). */
  placeRole: Role | null;
  /** Where they are, by name: a node, or "the workspace". */
  placeName: string;
  /** They may rerun the experiment as their own (it's offered only then). */
  canRerun?: boolean;
}

export function readOnlyReason(
  t: FileTranslator,
  { experiment, placeRole, placeName, canRerun = true }: Place): ReadOnlyReason | null {
  if (experiment) {
    if (experiment.access === "writer") return null;
    // Its maintainer (its author until handed over) and collaborators edit it.
    const maintainer = experiment.maintainerName ?? t("maintainerFallback");
    const rerun = canRerun ? t("rerunHint") : "";
    if (experiment.status === "archived") {
      return {
        kind: "archived",
        label: t("archivedLabel"),
        detail: experiment.mine
          ? t("restoreOwn")
          : t("restoreOther", { maintainer, rerun }),
      };
    }
    const who = experiment.collaborators.length > 0 ? t("editors", { maintainer }) : maintainer;
    return {
      kind: "not-maintainer",
      label: t("editorsLabel", { who }),
      detail: t("editorsDetail", { who, rerun }),
    };
  }
  if (hasRole(placeRole, "editor")) return null;
  // Who could grant more isn't named: a viewer may not be allowed to see grants.
  return {
    kind: "view-only",
    label: t("viewLabel"),
    detail: t("viewDetail", { placeName }),
  };
}

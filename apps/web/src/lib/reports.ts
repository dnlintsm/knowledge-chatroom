import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

type Schema = components["schemas"];

export type ReportKind = Schema["ReportKind"];
export type ReportStatus = Schema["ReportStatus"];
export type ReportDetails = Schema["ReportDetails"];
export type NewReport = Schema["NewReport"];
export type ReportPage = Schema["ReportPage"];
export type PlatformReport = Schema["PlatformReport"];
export type PlatformReportPage = Schema["PlatformReportPage"];
export type PlatformReportAnswer = Schema["PlatformReportAnswer"];
export type PlatformReportChange = Schema["PlatformReportChange"];

export const REPORT_KINDS: ReportKind[] = ["problem", "idea"];
export const REPORT_STATUSES: ReportStatus[] = ["new", "planned", "fixed", "closed"];
export const MAX_MESSAGE = 5000;
export const MAX_SCREENSHOTS = 3;
/** The image types a report takes, for the file picker. */
export const SCREENSHOT_TYPES = "image/png,image/jpeg,image/webp";
export const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "";

/** The explorer's views (layout.ts), as a report names them. */
const SCREENS: Record<string, ReportDetails["screen"]> = {
  files: "files",
  search: "search",
  knowledge: "knowledge",
  runs: "experiments",
  skills: "plugins",
  memory: "memory",
};

/**
 * The technical details a report carries. Only which kind of screen it was: a
 * file's, node's or Experiment's name may be one its readers must not see.
 */
export function reportDetails(at: { view: string; place: ReportDetails["place"]; language: string; browser: string }): ReportDetails {
  return {
    version: APP_VERSION,
    screen: SCREENS[at.view] ?? "other",
    place: at.place,
    browser: at.browser.slice(0, 400),
    language: at.language,
  };
}

/** What went wrong with sending, as a key of the `reports` messages. */
export function sendProblem(status: number): "signedOut" | "tooLarge" | "tooMany" | "sendFailed" {
  if (status === 401) return "signedOut";
  if (status === 413) return "tooLarge";
  if (status === 429) return "tooMany";
  return "sendFailed";
}

// Long enough to read a screen of text, short enough for the limits on a report.
const LONGEST_SIDE = 2400;
const LARGE_IMAGE = 3 * 1024 * 1024;

/** The size an image is drawn at: as it is, or its longest side at most LONGEST_SIDE. */
export function drawnSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, LONGEST_SIDE / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * The picture itself and nothing else: drawn anew, so what a photo or a
 * screenshot tool put in the file besides it (where it was taken, by whom)
 * isn't sent. Throws when the browser can't read it as an image.
 */
export async function pictureOnly(file: Blob): Promise<Blob> {
  const image = await createImageBitmap(file);
  try {
    const { width, height } = drawnSize(image.width, image.height);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("No canvas");
    context.drawImage(image, 0, 0, width, height);
    const as = (type: string) =>
      new Promise<Blob>((done, fail) => canvas.toBlob((b) => (b ? done(b) : fail(new Error("Not drawn"))), type, 0.85));
    const png = file.type === "image/jpeg" ? null : await as("image/png");
    return png && png.size <= LARGE_IMAGE ? png : await as("image/jpeg");
  } finally {
    image.close();
  }
}

/** The bytes in base64. */
export async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  // In pieces: a call takes only so many arguments.
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

const TITLE_LENGTH = 80;

/**
 * A draft for a GitHub issue, to be checked before it is used: an issue may be
 * public. It leaves out who sent the report, the workspace, the admins' note,
 * the screenshots and every id. The person's own words may still name
 * something, so the admin reads them first. In English, as the project's
 * issues are.
 */
export function githubDraft(report: Pick<PlatformReport, "kind" | "message" | "details">): { title: string; body: string } {
  const first = report.message.split("\n", 1)[0].trim();
  const title = first.length > TITLE_LENGTH ? `${first.slice(0, TITLE_LENGTH - 1).trimEnd()}…` : first;
  const details = report.details;
  const lines = details
    ? [
        "",
        "**Details**",
        "",
        ...(details.version ? [`- Version: ${details.version}`] : []),
        `- Screen: ${details.screen} (${details.place})`,
        `- Browser: ${details.browser}`,
        `- Language: ${details.language}`,
      ]
    : [];
  return {
    title,
    body: [report.kind === "idea" ? "**Idea from someone using the app**" : "**Problem reported from inside the app**", "", report.message, ...lines].join("\n"),
  };
}

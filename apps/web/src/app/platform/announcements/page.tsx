import { PlatformAnnouncements } from "@/components/workspace/platform-announcements";
import { PlatformPage } from "@/components/workspace/platform-page";
import { requireSignIn } from "../sign-in";

export const dynamic = "force-dynamic";

/** What the platform admins tell everyone (docs/specs/workspaces.md, "Announcements"). */
export default async function PlatformAnnouncementsPage() {
  await requireSignIn("/platform/announcements");
  return (
    <PlatformPage section="announcements">
      <PlatformAnnouncements />
    </PlatformPage>
  );
}

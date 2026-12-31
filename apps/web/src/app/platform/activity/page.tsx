import { PlatformActivity } from "@/components/workspace/platform-activity";
import { PlatformPage } from "@/components/workspace/platform-page";
import { requireSignIn } from "../sign-in";

export const dynamic = "force-dynamic";

/** Changes to who the platform admins are and to announcements (docs/specs/workspaces.md, "Platform admins"). */
export default async function PlatformActivityPage() {
  await requireSignIn("/platform/activity");
  return (
    <PlatformPage section="activity">
      <PlatformActivity />
    </PlatformPage>
  );
}

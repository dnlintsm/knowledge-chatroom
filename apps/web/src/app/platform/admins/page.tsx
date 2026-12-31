import { PlatformAdmins } from "@/components/workspace/platform-admins";
import { PlatformPage } from "@/components/workspace/platform-page";
import { requireSignIn } from "../sign-in";

export const dynamic = "force-dynamic";

/** Who the platform admins are (docs/specs/workspaces.md, "Platform admins"). */
export default async function PlatformAdminsPage() {
  const login = await requireSignIn("/platform/admins");
  return (
    <PlatformPage section="admins">
      <PlatformAdmins login={login} />
    </PlatformPage>
  );
}

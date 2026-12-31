import { PlatformPage } from "@/components/workspace/platform-page";
import { PlatformReports } from "@/components/workspace/platform-reports";
import { requireSignIn } from "../sign-in";

export const dynamic = "force-dynamic";

/** What people reported from inside the app (docs/operate/reports.md). */
export default async function PlatformReportsPage() {
  await requireSignIn("/platform/reports");
  return (
    <PlatformPage section="reports">
      <PlatformReports />
    </PlatformPage>
  );
}

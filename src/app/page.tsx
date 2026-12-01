import { isPasswordConfigured, verifyServerComponentSession } from "@/lib/auth";
import { isLiveTrucksControlConfigured } from "@/lib/truckscontrol";
import { LoginScreen } from "@/components/LoginScreen";
import { TrucksControlDashboard } from "@/components/TrucksControlDashboard";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const session = await verifyServerComponentSession();
  const passwordConfigured = isPasswordConfigured();
  const mode = isLiveTrucksControlConfigured() ? "live" : "demo";

  if (!session) {
    return <LoginScreen passwordConfigured={passwordConfigured} />;
  }

  return <TrucksControlDashboard initialMode={mode} />;
}

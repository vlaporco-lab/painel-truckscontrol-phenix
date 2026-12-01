import {
  isPasswordConfigured,
  jsonNoStore,
  verifyRequestSession,
} from "@/lib/auth";
import { isLiveTrucksControlConfigured } from "@/lib/truckscontrol";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const session = await verifyRequestSession(request);
  const mode = isLiveTrucksControlConfigured() ? "live" : "demo";

  if (!session) {
    return jsonNoStore(
      {
        authenticated: false,
        passwordConfigured: isPasswordConfigured(),
        mode,
      },
      { status: 401 }
    );
  }

  return jsonNoStore({
    authenticated: true,
    passwordConfigured: true,
    mode,
    expiresAt: session.exp,
  });
}

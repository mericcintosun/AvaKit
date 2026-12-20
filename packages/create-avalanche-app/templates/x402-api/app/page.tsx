import { PaidApi } from "@/components/paid-api";
import { settings } from "@/lib/x402";

// Read at request time: the page shows the settings the server runs with now.
export const dynamic = "force-dynamic";

export default function Home() {
  return <PaidApi settings={settings()} />;
}

// The Settings page, opened by the profile's "Settings" button while paid plans are open (art-daddy/backlog#910 and the owner's decisions
// of 19 Dec 2026). This round it holds one thing: the watermark and end card switches (BrandingSwitches.tsx), which the export window no
// longer offers. Its text follows the owner's rule: anything a person reads is normal white text; small grey type only for secondary hints.
import { useNavigate } from "react-router-dom";

import { BrandingSection } from "./BrandingSwitches";

export default function SettingsPage() {
  const navigate = useNavigate();
  return (
    <div className="h-full overflow-auto bg-bg">
      <div className="mx-auto w-full max-w-2xl px-8 py-10">
        <button
          onClick={() => navigate(-1)}
          className="text-sm text-ink hover:opacity-80"
          aria-label="Go back"
        >
          ← Back
        </button>
        <h1 className="mt-4 text-xl font-semibold text-ink">Settings</h1>
        <BrandingSection />
      </div>
    </div>
  );
}

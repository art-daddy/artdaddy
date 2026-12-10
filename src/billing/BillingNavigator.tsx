// Brings the billing screen forward when something outside it asks: the link back from the payment
// page, or the "Get credits" offer on an out-of-credits message. Each request is acted on once, so
// this component remounting (sign-in, a gate opening) can never replay an old one.
import { useEffect, useSyncExternalStore } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { getBillingRequest, subscribeBillingRequests, takeBillingRequest } from "./returnLink";
import { useBilling } from "./store";

export default function BillingNavigator() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const request = useSyncExternalStore(subscribeBillingRequests, getBillingRequest);

  useEffect(() => {
    const taken = takeBillingRequest();
    if (!taken) return;
    if (pathname !== "/billing") {
      navigate("/billing"); // the screen reads the account itself when it opens
    } else if (taken.kind === "return") {
      // Already open, so it will not remount: tell it to look again.
      void useBilling.getState().refresh({ quiet: true, force: true });
    }
  }, [request, pathname, navigate]);

  return null;
}

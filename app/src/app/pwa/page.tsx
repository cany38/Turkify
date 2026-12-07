import { TurkifyApp } from "../../components/turkify-app";
import { AccessGate } from "../../components/access-gate";
import { PwaRuntime } from "../../components/pwa-runtime";

export default function PwaPage() {
  return (
    <AccessGate>
      <PwaRuntime>
        <TurkifyApp runtime="pwa" />
      </PwaRuntime>
    </AccessGate>
  );
}

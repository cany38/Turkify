import { TurkifyApp } from "../../components/turkify-app";
import { PwaRuntime } from "../../components/pwa-runtime";

export default function PwaPage() {
  return (
    <PwaRuntime>
      <TurkifyApp runtime="pwa" />
    </PwaRuntime>
  );
}

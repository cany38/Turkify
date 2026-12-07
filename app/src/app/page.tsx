import { TurkifyApp } from "../components/turkify-app";
import { AccessGate } from "../components/access-gate";

export default function Home() {
  return <AccessGate><TurkifyApp /></AccessGate>;
}

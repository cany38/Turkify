export type DataDeleteStage = "closed" | "orange" | "red" | "done";
export type DataDeleteAction = "open" | "cancel" | "continue" | "confirm";

/** Two explicit confirmations: orange "Devam et" then red "Onayla". */
export function nextDeleteStage(stage: DataDeleteStage, action: DataDeleteAction): DataDeleteStage {
  if (action === "cancel") return "closed";
  if (action === "open") return stage === "closed" ? "orange" : stage;
  if (action === "continue") return stage === "orange" ? "red" : stage;
  if (action === "confirm") return stage === "red" ? "done" : stage;
  return stage;
}

import type { Commands } from "../../../websocket/models.jsonschema";

type Session = NonNullable<
  Commands["brewery/carbonation/get"]["result"]["batch"]["carbonations"]
>[number];
type Fact = NonNullable<Session["facts"]>[number];

export const sessionEditors = [
  "edit",
  "finish",
  "equipment",
  "priming_mass",
  "forced_mass",
  "forced_actual",
] as const;
export type SessionEditor = (typeof sessionEditors)[number];
export type CarbonationEditor =
  | { kind: "new" | "historical" }
  | { kind: SessionEditor }
  | { kind: "fact"; factKind: Fact["kind"]; factId?: string };

export type CarbonationPosition =
  | { sessionId: string; editor?: Exclude<CarbonationEditor, { kind: "new" | "historical" }> }
  | { sessionId?: undefined; editor: { kind: "new" | "historical" } };

export type CarbonationNavigation = {
  position?: CarbonationPosition;
  open: (position: CarbonationPosition) => void;
  back: () => void;
  list: () => void;
  confirmed: (sessionId?: string) => void;
  interrupted: boolean;
  markWrite: (pending: boolean) => void;
};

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
  "priming_note",
  "forced_mass",
  "forced_actual",
] as const;
export type SessionEditor = (typeof sessionEditors)[number];
export const sessionPages = ["charts", "journal", "equipment_history"] as const;
export type SessionPage = (typeof sessionPages)[number];
export type RegistrationStep = "method" | "mode" | "new";

export const processFormCommands = [
  "connect",
  "charge",
  "finish_early",
  "confirm_spunding",
  "confirm_primer",
  "switch_continuous",
  "switch_periodic",
] as const;
export type ProcessFormCommand = (typeof processFormCommands)[number];

export type CarbonationEditor =
  | { kind: RegistrationStep | "historical" }
  | { kind: SessionEditor | SessionPage }
  | { kind: "transition"; command: ProcessFormCommand; entryId: string }
  | { kind: "fact"; factKind: Fact["kind"]; factId?: string };

export type CarbonationPosition =
  | {
      sessionId: string;
      editor?: Exclude<CarbonationEditor, { kind: RegistrationStep | "historical" }>;
    }
  | { sessionId?: undefined; editor: { kind: RegistrationStep | "historical" } };

export type CarbonationNavigation = {
  position?: CarbonationPosition;
  open: (position: CarbonationPosition) => void;
  back: () => void;
  list: () => void;
  confirmed: (sessionId?: string) => void;
  interrupted: boolean;
  markWrite: (pending: boolean) => void;
};

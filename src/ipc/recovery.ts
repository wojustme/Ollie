export type RecoveryTarget =
  | { kind: "turn"; seq: number }
  | { kind: "before_turn"; seq: number }
  | { kind: "rescue"; commit: string };

export interface RecoveryStamp {
  threadId: string;
  target: RecoveryTarget;
  revision: string;
  trees: { current: string; target: string; latest: string | null; head: string | null } | null;
}

export interface RecoveryChange {
  status: string;
  path: string;
}

export interface RecoveryPreview {
  stamp: RecoveryStamp;
  latestSeq: number;
  removedTurns: number;
  pendingRequestIds: string[];
  changes: RecoveryChange[];
  sinceLatest: RecoveryChange[];
  blocked: boolean;
}

export interface Rescue {
  commit: string;
  createdAt: number;
  destination: string;
}

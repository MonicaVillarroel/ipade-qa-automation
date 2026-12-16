// EXAMPLE of a client's naming policy (a made-up client). Copy the one line and change the prefix.
//
// `TTPL` marks a record as made by a test: T, then letters of the client. Short on purpose: other systems cap
// the length of a name, and a name cut short loses its right-hand end, the run's short id.
// Records are never deleted by this prefix: cleanup deletes by the Id the run recorded in its ledger.

import { namingPolicy } from "@rlm/runtime";

export const naming = namingPolicy("TTPL");

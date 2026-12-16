// The ONE bridge from a check kind to anything outside `kinds/` and `rlm-contracts`.
//
// A kind builds a SOQL string and must escape what it puts into it. The escaper lives in `rlm-infra`,
// which a kind may not import (the allow-list would then admit the connection too). So exactly one name is
// handed over here, and a test holds this file's export list to exactly that name.
export { soqlEscape } from "@rlm/infra";

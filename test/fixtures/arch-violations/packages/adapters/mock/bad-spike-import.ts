// VIOLATION: production code (packages/*) must never import a Phase 0 spike artifact.
import { artifact } from "../../../spikes/some-spike/artifact";

export function useArtifact(): string {
  return artifact;
}

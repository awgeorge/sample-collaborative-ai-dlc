import { validateReleaseBundle } from '../lambda/shared/platform/release-bundle.js';
import { readReleaseFidelityGaps } from '../lambda/shared/aidlc-release-fidelity.js';
import { unhonouredValues } from '../lambda/shared/aidlc-capabilities.js';
import { PlatformError } from '../lambda/shared/platform/contracts.js';

export async function reviewMethodology(bundle) {
  const checked = validateReleaseBundle(bundle);
  const gaps = await readReleaseFidelityGaps({
    manifest: checked.manifest,
    readText: async (key) => {
      if (key === checked.manifest.catalog.key) return checked.catalogText;
      const object = checked.objects.get(key);
      if (!object)
        throw new PlatformError('RELEASE_OBJECT_MISSING', 'The bundle omits a required object');
      return object.body;
    },
  });
  return {
    verification: 'bundle-integrity',
    releaseId: checked.manifest.releaseId,
    importerRevision: checked.manifest.importerRevision,
    closureDigest: checked.manifest.closureDigest,
    objectCount: checked.objects.size,
    objectBytes: checked.objectBytes,
    structurallyValid: checked.manifest.compatibility?.structurallyValid === true,
    unhonouredBehaviorCount: unhonouredValues({ fidelityGaps: gaps }).length,
  };
}

import { verifiedCatalog } from './intent-npm-catalog.js';

// Local worker tests use the same verification as packaging. The build
// replaces this module with verified literals, leaving no host resolver.
export const { libraries } = verifiedCatalog();

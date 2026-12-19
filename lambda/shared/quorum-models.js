// The effective per-CLI map for the Quorum one-shot surfaces (discussion
// assist, Quorum edit planning/apply): the dedicated quorum row wins, then the
// legacy flat selection, then the fallback row. Shaped exactly like cliModels
// so runOneShotPrompt consumes it unchanged (agent blocks play no part in
// one-shot calls — there is no persona, so there is no tier).
export const quorumCliModels = ({ cliModels = null, tierModels = null } = {}) => {
  const merged = {
    ...tierModels?.fallback,
    ...cliModels,
    ...tierModels?.quorum,
  };
  return Object.keys(merged).length > 0 ? merged : null;
};

export const policyPaths = (env: NodeJS.ProcessEnv) => ({
  binary: env.POLICYGATE_BIN || "/usr/local/bin/policygate",
  config: env.POLICY_CONFIG || "/etc/firebird/policygate.yaml",
  stateDir: env.POLICY_STATE_DIR || "/data/policy",
});

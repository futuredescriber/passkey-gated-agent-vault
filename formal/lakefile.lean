import Lake
open Lake DSL

package «vault-spec» where
  moreLeanArgs := #["-DwarningAsError=true"]

lean_lib Core
lean_lib Vault
@[default_target] lean_lib Blueprint

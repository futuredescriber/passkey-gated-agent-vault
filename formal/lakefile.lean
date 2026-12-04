import Lake
open Lake DSL

package «vault-spec» where
  moreLeanArgs := #["-DwarningAsError=true"]

lean_lib Core
lean_lib Vault
lean_lib Helper
lean_lib Fueler
lean_lib Composition
@[default_target] lean_lib Blueprint

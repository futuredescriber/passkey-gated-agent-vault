use crate::{
    constants::*,
    outside::*,
    setup::{check_vault_account, ParsedSetup},
    state::SavedTx,
    witness,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};

const MAX_PROCESSING_AGE: u64 = 150;
pub const MAX_ESTIMATE: u64 = 512 * 1024;

impl Account {
    fn bytes(&self) -> Result<Vec<u8>, String> {
        let Data::Binary(text, AccountEncoding::Base64) = &self.data else {
            return Err("expected base64 account".into());
        };
        let bytes = BASE64.decode(text).map_err(|_| "invalid account data")?;
        if self.space != bytes.len() as u64 || self.executable {
            return Err("unexpected account size or executable account".into());
        }
        Ok(bytes)
    }
    fn prefund(&self) -> Result<bool, String> {
        Ok(self.bytes()?.is_empty() && self.owner == SYSTEM_PROGRAM_STR)
    }
}

impl Rpc {
    async fn accounts(
        &self,
        pubkeys: Vec<String>,
        slot: u64,
    ) -> Result<Vec<Option<Account>>, String> {
        let count = pubkeys.len();
        let params = AccountsParams {
            pubkeys,
            encoding: Some(Encoding::Base64),
            commitment: Some(Commitment::Finalized),
            min_slot: Some(slot),
        };
        let accounts: Vec<Option<Account>> = self
            .call("getMultipleAccounts", params, Some(16 * 1024))
            .await?;
        if accounts.len() != count {
            return Err("wrong account count".into());
        }
        Ok(accounts)
    }
    async fn json(&self, method: &str, params: Value) -> Result<Value, String> {
        let request = json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}).to_string();
        let value: String = self.call("jsonRequest", request, None).await?;
        serde_json::from_str(&value).map_err(|_| format!("{method}: malformed result"))
    }
    async fn rent(&self, size: usize) -> Result<u64, String> {
        self.json(
            "getMinimumBalanceForRentExemption",
            json!([size, {"commitment":"finalized"}]),
        )
        .await?
        .as_u64()
        .ok_or_else(|| "invalid rent".into())
    }
    pub async fn admit(
        &self,
        s: &ParsedSetup,
        signature: &str,
        fee: u64,
    ) -> Result<[u8; 32], String> {
        let signature_bytes = witness::signature_bytes(signature)?;
        if self.json("getGenesisHash", json!([])).await?.as_str() != Some(s.network_str().as_str())
        {
            return Err("SOL RPC is on another network".into());
        }
        let params = TransactionParams {
            signature: signature.into(),
            version: Some(0),
            encoding: Some(Encoding::Base64),
            commitment: Some(Commitment::Finalized),
        };
        let larger = (self.estimate * 4).min(MAX_ESTIMATE);
        let first = self
            .call("getTransaction", params.clone(), Some(self.estimate))
            .await;
        let receipt: Option<Receipt> = match first {
            Err(CallFailure::ResponseTooLarge) if larger > self.estimate => {
                self.call("getTransaction", params, Some(larger)).await?
            }
            other => other?,
        };
        let receipt = receipt.ok_or("deposit receipt unavailable")?;
        let Encoded::Binary(text, BinaryEncoding::Base64) = receipt.transaction.transaction else {
            return Err("expected binary base64 transaction".into());
        };
        if text.len() > MAX_TRANSACTION_BYTES.div_ceil(3) * 4 {
            return Err("oversized transaction".into());
        }
        let wire = BASE64
            .decode(text)
            .map_err(|_| "invalid transaction base64")?;
        let meta = receipt.transaction.meta.ok_or("missing deposit metadata")?;
        let (sender, post) = witness::verify(
            &wire,
            &signature_bytes,
            &meta,
            &s.deposit,
            &s.forbidden_creators(),
        )?;
        let accounts = self
            .accounts(vec![s.vault_str(), s.deposit_str()], receipt.slot)
            .await?;
        if let Some(v) = &accounts[0] {
            if !v.prefund()? {
                return Err("vault already exists".into());
            }
        }
        let intake = accounts[1].as_ref().ok_or("missing intake")?;
        if !intake.prefund()? {
            return Err("intake must be an empty System account".into());
        }
        witness::check_balance(
            intake.lamports,
            post,
            &[
                self.rent(VAULT_LEN).await?,
                self.rent(165).await?,
                s.agent_fee,
                fee,
                CYCLES_CONTRIBUTION,
            ],
        )?;
        Ok(sender)
    }
    async fn produced_block(&self) -> Result<(u64, [u8; 32], u64), String> {
        let tip: u64 = self
            .call(
                "getSlot",
                Some(SlotParams {
                    commitment: Some(Commitment::Finalized),
                }),
                None,
            )
            .await?;
        for slot in (tip.saturating_sub(3)..=tip).rev() {
            let params = BlockParams {
                slot,
                commitment: Some(Finalized::Finalized),
                rewards: Some(false),
                details: Some(Details::None),
                version: Some(0),
            };
            match self
                .call::<_, Option<Block>>("getBlock", params, None)
                .await
            {
                Ok(Some(block)) => {
                    return Ok((
                        slot,
                        decode_address(&block.blockhash)?,
                        block.height.ok_or("missing produced block height")?,
                    ))
                }
                Ok(None) => continue,
                Err(CallFailure::Other(e))
                    if e.starts_with("getBlock (-32007)") || e.starts_with("getBlock (-32009)") =>
                {
                    continue
                }
                Err(e) => return Err(e.into()),
            }
        }
        Err("no recent finalized produced block".into())
    }
    pub async fn blockhash(&self) -> Result<([u8; 32], u64), String> {
        let (_, hash, height) = self.produced_block().await?;
        Ok((
            hash,
            height
                .checked_add(MAX_PROCESSING_AGE)
                .ok_or("block height overflow")?,
        ))
    }
    pub async fn send(&self, bytes: &[u8]) -> Result<(), String> {
        let params = SendParams {
            transaction: BASE64.encode(bytes),
            skip: Some(false),
            retries: Some(0),
            commitment: Some(Commitment::Confirmed),
            encoding: Some(Encoding::Base64),
        };
        let signature: String = self.call("sendTransaction", params, None).await?;
        if bs58::encode(&bytes[1..65]).into_string() != signature {
            return Err("wrong sendTransaction signature".into());
        }
        Ok(())
    }
    pub async fn balance(&self, key: String) -> Result<u64, String> {
        Ok(self.accounts(vec![key], 0).await?[0]
            .as_ref()
            .map_or(0, |a| a.lamports))
    }
    pub async fn follow(
        &self,
        s: &ParsedSetup,
        saved: &SavedTx,
        creator: &str,
    ) -> Result<Follow, String> {
        let params = StatusParams {
            signatures: vec![saved.signature.clone()],
            history: Some(true),
        };
        let statuses: Vec<Option<Status>> = self.call("getSignatureStatuses", params, None).await?;
        let [status] = statuses.as_slice() else {
            return Err("invalid signature status length".into());
        };
        let finalized = status
            .as_ref()
            .filter(|s| s.confirmation == Some(Confirmation::Finalized));
        let success = finalized.is_some_and(|s| matches!(s.status, witness::Outcome::Ok));
        let slot = if success {
            finalized.unwrap().slot
        } else {
            let (slot, _, height) = self.produced_block().await?;
            if height <= saved.last_valid_block_height {
                return Ok(Follow::Pending);
            }
            slot.max(finalized.map_or(0, |s| s.slot))
        };
        let accounts = self.accounts(vec![s.vault_str()], slot).await?;
        if let Some(a) = &accounts[0] {
            if !a.prefund()? {
                let actual = check_vault_account(&decode_address(&a.owner)?, &a.bytes()?, s)?;
                if !success || encode_address(&actual) != creator {
                    return Err("vault contradicts opening receipt".into());
                }
                return Ok(Follow::Done);
            }
        }
        if success {
            return Err("finalized opening has no vault".into());
        }
        Ok(Follow::Expired)
    }
}

pub enum Follow {
    Done,
    Pending,
    Expired,
}

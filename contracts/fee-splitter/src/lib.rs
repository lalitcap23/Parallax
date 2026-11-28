#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, xdr::ToXdr, Address,
    Bytes, BytesN, Env, Map, Vec,
};

const TTL_THRESHOLD: u32 = 518_400;

const TTL_EXTEND_TO: u32 = 2_073_600;

const MAX_PROOF_LEN: u32 = 32;
const MAX_EPOCH_PAYOUTS: u32 = 64;

pub const MAX_CLAIM_WINDOW_SECS: u64 = 90 * 86_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    EpochExists = 1,
    EpochNotFound = 2,
    InvalidAmount = 3,
    AlreadyClaimed = 4,
    InvalidProof = 5,
    ExceedsEpochTotal = 6,
    ClaimWindowClosed = 7,
    ClaimWindowOpen = 8,
    NoPendingAdmin = 9,
    ProofTooLong = 10,
    InvalidDeadline = 11,
    DuplicateRecipient = 12,
    TooManyPayouts = 13,
    TotalOverflow = 14,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payout {
    pub recipient: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EpochInfo {
    pub root: BytesN<32>,
    pub total: i128,
    pub claimed: i128,

    pub claim_deadline: u64,
    pub reclaimed: bool,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    PendingAdmin,
    Token,
    Epoch(u32),
    Claimed(u32, Address),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EpochPosted {
    #[topic]
    pub epoch: u32,
    pub root: BytesN<32>,
    pub total: i128,
    pub claim_deadline: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Claimed {
    #[topic]
    pub epoch: u32,
    #[topic]
    pub recipient: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EpochReclaimed {
    #[topic]
    pub epoch: u32,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminChanged {
    pub new_admin: Address,
}

#[contract]
pub struct FeeSplitter;

#[contractimpl]
impl FeeSplitter {
    pub fn __constructor(env: Env, admin: Address, token: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Token, &token);
        bump_instance(&env);
    }

    pub fn post_epoch(
        env: Env,
        epoch: u32,
        payouts: Vec<Payout>,
        claim_deadline: u64,
    ) -> Result<(), Error> {
        let admin = read_admin(&env);
        admin.require_auth();

        if payouts.is_empty() {
            return Err(Error::InvalidAmount);
        }
        if payouts.len() > MAX_EPOCH_PAYOUTS {
            return Err(Error::TooManyPayouts);
        }
        let now = env.ledger().timestamp();
        if claim_deadline <= now || claim_deadline - now > MAX_CLAIM_WINDOW_SECS {
            return Err(Error::InvalidDeadline);
        }
        let key = DataKey::Epoch(epoch);
        if env.storage().persistent().has(&key) {
            return Err(Error::EpochExists);
        }

        let mut total = 0i128;
        let mut seen = Map::<Address, bool>::new(&env);
        let mut leaves = Vec::<BytesN<32>>::new(&env);
        for payout in payouts.iter() {
            if payout.amount <= 0 {
                return Err(Error::InvalidAmount);
            }
            if seen.contains_key(payout.recipient.clone()) {
                return Err(Error::DuplicateRecipient);
            }
            seen.set(payout.recipient.clone(), true);
            total = total
                .checked_add(payout.amount)
                .ok_or(Error::TotalOverflow)?;
            leaves.push_back(leaf_hash(&env, epoch, &payout.recipient, payout.amount));
        }
        let root = tree_root(&env, leaves);

        let info = EpochInfo {
            root,
            total,
            claimed: 0,
            claim_deadline,
            reclaimed: false,
        };
        env.storage().persistent().set(&key, &info);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        bump_instance(&env);

        token_client(&env).transfer(&admin, env.current_contract_address(), &total);

        EpochPosted {
            epoch,
            root: info.root,
            total,
            claim_deadline,
        }
        .publish(&env);
        Ok(())
    }

    pub fn reclaim(env: Env, epoch: u32) -> Result<i128, Error> {
        let admin = read_admin(&env);
        admin.require_auth();

        let key = DataKey::Epoch(epoch);
        let mut info: EpochInfo = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::EpochNotFound)?;
        if env.ledger().timestamp() <= info.claim_deadline {
            return Err(Error::ClaimWindowOpen);
        }
        if info.reclaimed {
            return Ok(0);
        }
        let remaining = info.total - info.claimed;
        info.reclaimed = true;
        env.storage().persistent().set(&key, &info);
        bump_instance(&env);

        if remaining > 0 {
            token_client(&env).transfer(&env.current_contract_address(), &admin, &remaining);
        }
        EpochReclaimed {
            epoch,
            amount: remaining,
        }
        .publish(&env);
        Ok(remaining)
    }

    pub fn propose_admin(env: Env, new_admin: Address) {
        read_admin(&env).require_auth();
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, &new_admin);
        bump_instance(&env);
    }

    pub fn accept_admin(env: Env) -> Result<(), Error> {
        let pending: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingAdmin)
            .ok_or(Error::NoPendingAdmin)?;
        pending.require_auth();
        env.storage().instance().set(&DataKey::Admin, &pending);
        env.storage().instance().remove(&DataKey::PendingAdmin);
        bump_instance(&env);
        AdminChanged { new_admin: pending }.publish(&env);
        Ok(())
    }

    pub fn claim(
        env: Env,
        epoch: u32,
        recipient: Address,
        amount: i128,
        proof: Vec<BytesN<32>>,
    ) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if proof.len() > MAX_PROOF_LEN {
            return Err(Error::ProofTooLong);
        }
        let key = DataKey::Epoch(epoch);
        let mut info: EpochInfo = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::EpochNotFound)?;
        if env.ledger().timestamp() > info.claim_deadline || info.reclaimed {
            return Err(Error::ClaimWindowClosed);
        }
        let claimed_key = DataKey::Claimed(epoch, recipient.clone());
        if env.storage().persistent().has(&claimed_key) {
            return Err(Error::AlreadyClaimed);
        }

        let leaf = leaf_hash(&env, epoch, &recipient, amount);
        if compute_root(&env, leaf, &proof) != info.root {
            return Err(Error::InvalidProof);
        }
        let new_claimed = info
            .claimed
            .checked_add(amount)
            .ok_or(Error::ExceedsEpochTotal)?;
        if new_claimed > info.total {
            return Err(Error::ExceedsEpochTotal);
        }

        info.claimed = new_claimed;
        env.storage().persistent().set(&key, &info);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage().persistent().set(&claimed_key, &true);
        env.storage()
            .persistent()
            .extend_ttl(&claimed_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        bump_instance(&env);

        token_client(&env).transfer(&env.current_contract_address(), &recipient, &amount);
        Claimed {
            epoch,
            recipient,
            amount,
        }
        .publish(&env);
        Ok(())
    }

    pub fn admin(env: Env) -> Address {
        read_admin(&env)
    }

    pub fn token(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Token).unwrap()
    }

    pub fn epoch(env: Env, epoch: u32) -> Option<EpochInfo> {
        env.storage().persistent().get(&DataKey::Epoch(epoch))
    }

    pub fn is_claimed(env: Env, epoch: u32, recipient: Address) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::Claimed(epoch, recipient))
    }

    pub fn leaf(env: Env, epoch: u32, recipient: Address, amount: i128) -> BytesN<32> {
        leaf_hash(&env, epoch, &recipient, amount)
    }
}

fn read_admin(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Admin).unwrap()
}

fn token_client(env: &Env) -> token::Client<'_> {
    let addr: Address = env.storage().instance().get(&DataKey::Token).unwrap();
    token::Client::new(env, &addr)
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

pub(crate) fn leaf_hash(env: &Env, epoch: u32, recipient: &Address, amount: i128) -> BytesN<32> {
    let mut data = Bytes::new(env);
    data.push_back(0x00);
    data.extend_from_array(&epoch.to_be_bytes());
    data.append(&recipient.clone().to_xdr(env));
    data.extend_from_array(&amount.to_be_bytes());
    env.crypto().sha256(&data).into()
}

fn node_hash(env: &Env, a: &BytesN<32>, b: &BytesN<32>) -> BytesN<32> {
    let (lo, hi) = if a.to_array() <= b.to_array() {
        (a, b)
    } else {
        (b, a)
    };
    let mut data = Bytes::new(env);
    data.push_back(0x01);
    data.append(&Bytes::from(lo.clone()));
    data.append(&Bytes::from(hi.clone()));
    env.crypto().sha256(&data).into()
}

fn compute_root(env: &Env, leaf: BytesN<32>, proof: &Vec<BytesN<32>>) -> BytesN<32> {
    let mut acc = leaf;
    for sibling in proof.iter() {
        acc = node_hash(env, &acc, &sibling);
    }
    acc
}

fn tree_root(env: &Env, mut level: Vec<BytesN<32>>) -> BytesN<32> {
    while level.len() > 1 {
        let mut next = Vec::new(env);
        let mut i = 0;
        while i < level.len() {
            let left = level.get(i).unwrap();
            let parent = match level.get(i + 1) {
                Some(right) => node_hash(env, &left, &right),
                None => left,
            };
            next.push_back(parent);
            i += 2;
        }
        level = next;
    }
    level.get(0).unwrap()
}

#[cfg(test)]
mod test;

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, String, Vec,
};
use std::vec::Vec as StdVec;

const DAY: u64 = 86_400;

fn node(env: &Env, a: &BytesN<32>, b: &BytesN<32>) -> BytesN<32> {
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

fn build_levels(env: &Env, leaves: &[BytesN<32>]) -> StdVec<StdVec<BytesN<32>>> {
    let mut levels = std::vec![leaves.to_vec()];
    while levels.last().unwrap().len() > 1 {
        let cur = levels.last().unwrap();
        let mut next = StdVec::new();
        let mut i = 0;
        while i < cur.len() {
            if i + 1 < cur.len() {
                next.push(node(env, &cur[i], &cur[i + 1]));
            } else {
                next.push(cur[i].clone());
            }
            i += 2;
        }
        levels.push(next);
    }
    levels
}

fn proof_for(env: &Env, levels: &[StdVec<BytesN<32>>], mut idx: usize) -> Vec<BytesN<32>> {
    let mut proof = Vec::new(env);
    for level in &levels[..levels.len() - 1] {
        let sib = idx ^ 1;
        if sib < level.len() {
            proof.push_back(level[sib].clone());
        }
        idx /= 2;
    }
    proof
}

struct Setup<'a> {
    env: Env,
    admin: Address,
    token: TokenClient<'a>,
    client: FeeSplitterClient<'a>,
}

fn setup() -> Setup<'static> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);

    let admin = Address::generate(&env);
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let token_addr = sac.address();
    StellarAssetClient::new(&env, &token_addr).mint(&admin, &1_000_000_000_000);

    let contract_id = env.register(FeeSplitter, (admin.clone(), token_addr.clone()));
    let client = FeeSplitterClient::new(&env, &contract_id);
    let token = TokenClient::new(&env, &token_addr);
    Setup {
        env,
        admin,
        token,
        client,
    }
}

struct Epoch {
    recipients: StdVec<Address>,
    amounts: StdVec<i128>,
    levels: StdVec<StdVec<BytesN<32>>>,
}

fn make_epoch(s: &Setup, epoch: u32, amounts: &[i128]) -> Epoch {
    let recipients: StdVec<Address> = amounts.iter().map(|_| Address::generate(&s.env)).collect();
    let leaves: StdVec<BytesN<32>> = recipients
        .iter()
        .zip(amounts)
        .map(|(r, a)| s.client.leaf(&epoch, r, a))
        .collect();
    let levels = build_levels(&s.env, &leaves);
    Epoch {
        recipients,
        amounts: amounts.to_vec(),
        levels,
    }
}

fn root(e: &Epoch) -> BytesN<32> {
    e.levels.last().unwrap()[0].clone()
}

fn payouts(s: &Setup, e: &Epoch) -> Vec<Payout> {
    let mut result = Vec::new(&s.env);
    for (recipient, amount) in e.recipients.iter().zip(e.amounts.iter()) {
        result.push_back(Payout {
            recipient: recipient.clone(),
            amount: *amount,
        });
    }
    result
}

fn post(s: &Setup, epoch: u32, e: &Epoch, deadline: u64) {
    s.client.post_epoch(&epoch, &payouts(s, e), &deadline);
}

#[test]
fn post_and_claim_all_recipients_odd_tree() {
    let s = setup();
    let amounts = [100_0000000i128, 250_0000000, 37_5000000];
    let e = make_epoch(&s, 1, &amounts);
    let total: i128 = amounts.iter().sum();
    let deadline = s.env.ledger().timestamp() + 30 * DAY;

    let admin_before = s.token.balance(&s.admin);
    post(&s, 1, &e, deadline);
    assert_eq!(s.token.balance(&s.admin), admin_before - total);
    assert_eq!(s.token.balance(&s.client.address), total);
    assert_eq!(s.client.epoch(&1).unwrap().root, root(&e));

    for (i, r) in e.recipients.iter().enumerate() {
        let proof = proof_for(&s.env, &e.levels, i);
        s.client.claim(&1, r, &e.amounts[i], &proof);
        assert_eq!(s.token.balance(r), e.amounts[i]);
        assert!(s.client.is_claimed(&1, r));
    }
    let info = s.client.epoch(&1).unwrap();
    assert_eq!(info.claimed, total);
    assert_eq!(s.token.balance(&s.client.address), 0);
}

#[test]
fn single_leaf_tree_has_empty_proof() {
    let s = setup();
    let e = make_epoch(&s, 2, &[5_0000000]);
    let deadline = s.env.ledger().timestamp() + DAY;
    post(&s, 2, &e, deadline);
    s.client
        .claim(&2, &e.recipients[0], &5_0000000, &Vec::new(&s.env));
    assert_eq!(s.token.balance(&e.recipients[0]), 5_0000000);
}

#[test]
fn larger_tree_every_leaf_claims() {
    let s = setup();
    let amounts: StdVec<i128> = (1..=11).map(|i| i * 1_0000000).collect();
    let e = make_epoch(&s, 3, &amounts);
    let total: i128 = amounts.iter().sum();
    post(&s, 3, &e, s.env.ledger().timestamp() + DAY);
    for (i, amount) in amounts.iter().enumerate() {
        let proof = proof_for(&s.env, &e.levels, i);
        s.client.claim(&3, &e.recipients[i], amount, &proof);
    }
    assert_eq!(s.client.epoch(&3).unwrap().claimed, total);
}

#[test]
fn wrong_amount_or_recipient_is_rejected() {
    let s = setup();
    let e = make_epoch(&s, 1, &[10, 20, 30, 40]);
    post(&s, 1, &e, s.env.ledger().timestamp() + DAY);
    let proof = proof_for(&s.env, &e.levels, 0);

    assert_eq!(
        s.client.try_claim(&1, &e.recipients[0], &11, &proof),
        Err(Ok(Error::InvalidProof))
    );
    let stranger = Address::generate(&s.env);
    assert_eq!(
        s.client.try_claim(&1, &stranger, &10, &proof),
        Err(Ok(Error::InvalidProof))
    );

    let other = proof_for(&s.env, &e.levels, 2);
    assert_eq!(
        s.client.try_claim(&1, &e.recipients[0], &10, &other),
        Err(Ok(Error::InvalidProof))
    );
}

#[test]
fn leaf_for_other_epoch_is_rejected() {
    let s = setup();
    let e1 = make_epoch(&s, 1, &[10, 20]);
    post(&s, 1, &e1, s.env.ledger().timestamp() + DAY);

    post(&s, 2, &e1, s.env.ledger().timestamp() + DAY);
    let proof = proof_for(&s.env, &e1.levels, 0);
    assert_eq!(
        s.client.try_claim(&2, &e1.recipients[0], &10, &proof),
        Err(Ok(Error::InvalidProof))
    );
}

#[test]
fn double_claim_is_rejected() {
    let s = setup();
    let e = make_epoch(&s, 1, &[10, 20]);
    post(&s, 1, &e, s.env.ledger().timestamp() + DAY);
    let proof = proof_for(&s.env, &e.levels, 1);
    s.client.claim(&1, &e.recipients[1], &20, &proof);
    assert_eq!(
        s.client.try_claim(&1, &e.recipients[1], &20, &proof),
        Err(Ok(Error::AlreadyClaimed))
    );
}

#[test]
fn post_epoch_funds_every_committed_leaf() {
    let s = setup();
    let e = make_epoch(&s, 1, &[100, 200]);
    let before = s.token.balance(&s.admin);
    post(&s, 1, &e, s.env.ledger().timestamp() + DAY);
    assert_eq!(s.token.balance(&s.admin), before - 300);
    assert_eq!(s.client.epoch(&1).unwrap().total, 300);
    s.client
        .claim(&1, &e.recipients[1], &200, &proof_for(&s.env, &e.levels, 1));
    s.client
        .claim(&1, &e.recipients[0], &100, &proof_for(&s.env, &e.levels, 0));
    assert_eq!(s.token.balance(&s.client.address), 0);
}

#[test]
fn failed_funding_does_not_create_epoch() {
    let s = setup();
    let mut payouts = Vec::new(&s.env);
    payouts.push_back(Payout {
        recipient: Address::generate(&s.env),
        amount: s.token.balance(&s.admin) + 1,
    });
    let result = s
        .client
        .try_post_epoch(&1, &payouts, &(s.env.ledger().timestamp() + DAY));
    assert!(result.is_err());
    assert!(s.client.epoch(&1).is_none());
    assert_eq!(s.token.balance(&s.client.address), 0);
}

#[test]
fn input_validation() {
    let s = setup();
    let e = make_epoch(&s, 1, &[10]);
    let now = s.env.ledger().timestamp();
    assert_eq!(
        s.client.try_post_epoch(&1, &Vec::new(&s.env), &(now + DAY)),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        s.client.try_post_epoch(&1, &payouts(&s, &e), &now),
        Err(Ok(Error::InvalidDeadline))
    );
    let too_far = now + MAX_CLAIM_WINDOW_SECS + 1;
    assert_eq!(
        s.client.try_post_epoch(&1, &payouts(&s, &e), &too_far),
        Err(Ok(Error::InvalidDeadline))
    );

    post(&s, 99, &e, now + MAX_CLAIM_WINDOW_SECS);
    post(&s, 1, &e, now + DAY);
    assert_eq!(
        s.client.try_post_epoch(&1, &payouts(&s, &e), &(now + DAY)),
        Err(Ok(Error::EpochExists))
    );
    assert_eq!(
        s.client
            .try_claim(&1, &e.recipients[0], &0, &Vec::new(&s.env)),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        s.client
            .try_claim(&9, &e.recipients[0], &10, &Vec::new(&s.env)),
        Err(Ok(Error::EpochNotFound))
    );
    let mut long = Vec::new(&s.env);
    for _ in 0..33 {
        long.push_back(BytesN::from_array(&s.env, &[7u8; 32]));
    }
    assert_eq!(
        s.client.try_claim(&1, &e.recipients[0], &10, &long),
        Err(Ok(Error::ProofTooLong))
    );
}

#[test]
fn invalid_payout_lists_are_rejected() {
    let s = setup();
    let deadline = s.env.ledger().timestamp() + DAY;
    let recipient = Address::generate(&s.env);
    let mut zero = Vec::new(&s.env);
    zero.push_back(Payout {
        recipient: recipient.clone(),
        amount: 0,
    });
    assert_eq!(
        s.client.try_post_epoch(&1, &zero, &deadline),
        Err(Ok(Error::InvalidAmount))
    );

    let mut duplicate = Vec::new(&s.env);
    duplicate.push_back(Payout {
        recipient: recipient.clone(),
        amount: 10,
    });
    duplicate.push_back(Payout {
        recipient,
        amount: 20,
    });
    assert_eq!(
        s.client.try_post_epoch(&1, &duplicate, &deadline),
        Err(Ok(Error::DuplicateRecipient))
    );

    let mut overflow = Vec::new(&s.env);
    overflow.push_back(Payout {
        recipient: Address::generate(&s.env),
        amount: i128::MAX,
    });
    overflow.push_back(Payout {
        recipient: Address::generate(&s.env),
        amount: 1,
    });
    assert_eq!(
        s.client.try_post_epoch(&1, &overflow, &deadline),
        Err(Ok(Error::TotalOverflow))
    );

    let mut too_many = Vec::new(&s.env);
    for _ in 0..65 {
        too_many.push_back(Payout {
            recipient: Address::generate(&s.env),
            amount: 1,
        });
    }
    assert_eq!(
        s.client.try_post_epoch(&1, &too_many, &deadline),
        Err(Ok(Error::TooManyPayouts))
    );
}

#[test]
fn maximum_payout_count_is_postable() {
    let s = setup();
    let amounts = [1i128; 64];
    let e = make_epoch(&s, 1, &amounts);
    post(&s, 1, &e, s.env.ledger().timestamp() + DAY);
    assert_eq!(s.client.epoch(&1).unwrap().total, 64);
    assert_eq!(s.client.epoch(&1).unwrap().root, root(&e));
    s.client
        .claim(&1, &e.recipients[0], &1, &proof_for(&s.env, &e.levels, 0));
    s.client
        .claim(&1, &e.recipients[63], &1, &proof_for(&s.env, &e.levels, 63));
    assert_eq!(s.token.balance(&s.client.address), 62);
}

#[test]
fn deadline_and_reclaim_flow() {
    let s = setup();
    let e = make_epoch(&s, 1, &[10, 20, 30]);
    let start = s.env.ledger().timestamp();
    post(&s, 1, &e, start + DAY);
    s.client
        .claim(&1, &e.recipients[0], &10, &proof_for(&s.env, &e.levels, 0));

    assert_eq!(s.client.try_reclaim(&1), Err(Ok(Error::ClaimWindowOpen)));
    s.env.ledger().set_timestamp(start + DAY);
    assert_eq!(s.client.try_reclaim(&1), Err(Ok(Error::ClaimWindowOpen)));
    s.client
        .claim(&1, &e.recipients[1], &20, &proof_for(&s.env, &e.levels, 1));

    s.env.ledger().set_timestamp(start + DAY + 1);
    assert_eq!(
        s.client
            .try_claim(&1, &e.recipients[2], &30, &proof_for(&s.env, &e.levels, 2)),
        Err(Ok(Error::ClaimWindowClosed))
    );
    let before = s.token.balance(&s.admin);
    assert_eq!(s.client.reclaim(&1), 30);
    assert_eq!(s.token.balance(&s.admin), before + 30);
    assert_eq!(s.client.reclaim(&1), 0);
    assert_eq!(s.token.balance(&s.client.address), 0);
}

#[test]
fn post_epoch_requires_admin_auth() {
    let s = setup();
    let e = make_epoch(&s, 1, &[10]);
    post(&s, 1, &e, s.env.ledger().timestamp() + DAY);
    let auths = s.env.auths();
    assert!(
        auths.iter().any(|(addr, _)| *addr == s.admin),
        "admin must authorize post_epoch"
    );
}

#[test]
#[should_panic]
fn post_epoch_without_auth_panics() {
    let env = Env::default();
    env.ledger().set_timestamp(1_000_000);
    let admin = Address::generate(&env);
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let id = env.register(FeeSplitter, (admin, sac.address()));
    let client = FeeSplitterClient::new(&env, &id);

    let mut payouts = Vec::new(&env);
    payouts.push_back(Payout {
        recipient: Address::generate(&env),
        amount: 10,
    });
    client.post_epoch(&1, &payouts, &2_000_000);
}

#[test]
fn claim_needs_no_auth_and_pays_leaf_recipient_only() {
    let s = setup();
    let e = make_epoch(&s, 1, &[10, 20]);
    post(&s, 1, &e, s.env.ledger().timestamp() + DAY);
    s.client
        .claim(&1, &e.recipients[0], &10, &proof_for(&s.env, &e.levels, 0));

    let auths = s.env.auths();
    assert!(
        auths.is_empty(),
        "claim should not require auth, got {:?}",
        auths.len()
    );
    assert_eq!(s.token.balance(&e.recipients[0]), 10);
}

#[test]
fn two_step_admin_transfer() {
    let s = setup();
    let new_admin = Address::generate(&s.env);
    assert_eq!(s.client.try_accept_admin(), Err(Ok(Error::NoPendingAdmin)));
    s.client.propose_admin(&new_admin);
    assert_eq!(s.client.admin(), s.admin);
    s.client.accept_admin();
    assert_eq!(s.client.admin(), new_admin);
    assert_eq!(s.client.try_accept_admin(), Err(Ok(Error::NoPendingAdmin)));
}

#[test]
fn leaf_test_vectors() {
    let s = setup();
    let g = Address::from_string(&String::from_str(
        &s.env,
        "GBMUZ7DCFWJ47CI2FGFR4NIVSZNPPZENJJWNG7THSRWQWFZVNUNZJTR4",
    ));
    let c = Address::from_string(&String::from_str(
        &s.env,
        "CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL",
    ));
    let lg = s.client.leaf(&7, &g, &1_234_567);
    let lc = s.client.leaf(&42, &c, &987_654_321_000);
    std::println!("VECTOR_G={}", hex(&lg.to_array()));
    std::println!("VECTOR_C={}", hex(&lc.to_array()));
    assert_eq!(hex(&lg.to_array()), VECTOR_G);
    assert_eq!(hex(&lc.to_array()), VECTOR_C);

    let mut payouts = Vec::new(&s.env);
    payouts.push_back(Payout {
        recipient: c,
        amount: 987_654_321_000,
    });
    payouts.push_back(Payout {
        recipient: g,
        amount: 1_234_567,
    });
    s.client
        .post_epoch(&7, &payouts, &(s.env.ledger().timestamp() + DAY));
    assert_eq!(
        hex(&s.client.epoch(&7).unwrap().root.to_array()),
        VECTOR_ROOT
    );
    assert_eq!(s.client.epoch(&7).unwrap().total, 987_655_555_567);
}

const VECTOR_G: &str = "f00264a49baff66d378dae4de04980a02ef28ecca53361a15298e435e0fa8eb9";
const VECTOR_C: &str = "1f984028e837d6c4d8005fd562f5fb951c615deee93e18e7bd892238a1626552";
const VECTOR_ROOT: &str = "c9fdaa269755d00c380dccab492a1e857ce7cd0bbdd4a416d523fa42892d89ef";

fn hex(b: &[u8]) -> std::string::String {
    b.iter().map(|x| std::format!("{:02x}", x)).collect()
}

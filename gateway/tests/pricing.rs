use std::{fs, path::Path};

use proptest::prelude::*;
use serde::Deserialize;
use splitfill_gateway::pricing::{entitlement, payment};

#[derive(Deserialize)]
struct Vector {
    #[serde(rename = "C")]
    cost: u128,
    joins: Vec<u64>,
    expected_payments: Vec<u128>,
    expected_claimables: Vec<Vec<u128>>,
    expected_dust: Vec<u128>,
}

#[test]
fn shared_fixture_vectors() {
    let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/pricing");
    let mut count = 0;
    for entry in fs::read_dir(directory).unwrap() {
        let file = entry.unwrap().path();
        let vector: Vector = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        let mut inflow = 0;
        for (position, &index) in vector.joins.iter().enumerate() {
            assert_eq!(index, position as u64 + 1, "{file:?}");
            let paid = payment(vector.cost, index).unwrap();
            assert_eq!(paid, vector.expected_payments[position], "{file:?}");
            if index > 1 {
                inflow += paid;
            }
            let rebates: Vec<_> = (1..=index)
                .map(|reader| entitlement(vector.cost, reader, index).unwrap())
                .collect();
            assert_eq!(rebates, vector.expected_claimables[position], "{file:?}");
            let dust = inflow - rebates.into_iter().sum::<u128>();
            assert_eq!(dust, vector.expected_dust[position], "{file:?}");
        }
        count += 1;
    }
    assert_eq!(count, 20);
}

proptest! {
    #[test]
    fn epoch_accounting(cost in any::<u64>(), readers in 1_u64..=64) {
        let cost = u128::from(cost);
        let deposits: u128 = (2..=readers).map(|i| payment(cost, i).unwrap()).sum();
        let mut total = 0;
        for index in 1..=readers {
            let entitlement_now = entitlement(cost, index, readers).unwrap();
            let direct = cost * u128::from(readers - index) / (u128::from(readers) * u128::from(index));
            prop_assert_eq!(entitlement_now, direct);
            total += entitlement_now;
            let paid = payment(cost, index).unwrap();
            prop_assert!(entitlement_now <= paid);
            prop_assert!(paid - entitlement_now <= cost);
            if index < readers {
                prop_assert!(entitlement(cost, index, readers - 1).unwrap() <= entitlement_now);
            }
        }
        prop_assert!(total <= deposits);
        let bound = if readers == 1 { 0 } else { u128::from(2 * readers - 3) };
        prop_assert!(deposits - total <= bound);
    }
}

#[test]
fn full_width_and_invalid_index() {
    assert_eq!(payment(u128::MAX, 2).unwrap(), u128::MAX / 2 + 1);
    assert_eq!(
        entitlement(u128::MAX, 1, u64::MAX).unwrap(),
        u128::MAX - u128::MAX / u128::from(u64::MAX)
    );
    assert_eq!(entitlement(u128::MAX, u64::MAX, u64::MAX).unwrap(), 0);
    assert!(payment(1, 0).is_err());
    assert!(entitlement(1, 3, 2).is_err());
}

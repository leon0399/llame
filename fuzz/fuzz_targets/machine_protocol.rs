#![no_main]

use std::fmt::Debug;

use libfuzzer_sys::fuzz_target;
use machine_protocol::v1::{
    CreateWorktreeRequest, OpenSessionRequest, ReplaceTextRequest, SearchFilesRequest,
};
use prost::Message;

fn check_round_trip<T: Message + Default + PartialEq + Debug>(input: &[u8]) {
    if let Ok(message) = T::decode(input) {
        let encoded = message.encode_to_vec();
        let decoded = T::decode(encoded.as_slice()).expect("encoded request must decode");
        assert_eq!(decoded, message);
    }
}

fuzz_target!(|input: &[u8]| {
    check_round_trip::<CreateWorktreeRequest>(input);
    check_round_trip::<OpenSessionRequest>(input);
    check_round_trip::<ReplaceTextRequest>(input);
    check_round_trip::<SearchFilesRequest>(input);
});

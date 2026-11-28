#![no_main]

use libfuzzer_sys::fuzz_target;
use machine_core::config::Config;

fuzz_target!(|input: &[u8]| {
    if let Ok(text) = std::str::from_utf8(input)
        && let Ok(config) = toml::from_str::<Config>(text)
    {
        let encoded = toml::to_string(&config).expect("Machine config must serialize");
        let decoded = toml::from_str::<Config>(&encoded).expect("serialized config must parse");
        assert_eq!(decoded, config);
    }
});

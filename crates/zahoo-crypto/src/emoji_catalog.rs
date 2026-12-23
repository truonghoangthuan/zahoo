use std::collections::HashMap;
use std::sync::OnceLock;

/// Bundled offline reaction emoji allowlist (~240 single emojis across 8 categories).
/// Strict superset of the original 20 `CURATED_REACTION_EMOJIS`.
pub const REACTION_EMOJI_CATALOG: &[&str] = &[
    // Original 20 curated emojis (indices 0..20)
    "👍", "👎", "❤️", "😂", "😮", "😢", "😡", "🎉", "🔥", "👀",
    "🙏", "✨", "💯", "🚀", "👏", "🤔", "🫡", "✅", "❓", "💙",
    // Smileys (30)
    "😀", "😃", "😄", "😁", "😅", "🤣", "😊", "😇", "🙂", "😉",
    "😍", "🥰", "😘", "😋", "😜", "🤪", "🤨", "🧐", "🤓", "😎",
    "🥳", "😏", "😒", "😞", "😔", "😟", "😕", "🥺", "😭", "😤",
    // More Smileys (15)
    "🤯", "😳", "🥵", "🥶", "😱", "😨", "😴", "🤤", "🤢", "🤮",
    "🤧", "😷", "🤒", "🤠", "🤡",
    // Gestures (25)
    "👌", "🤌", "🤏", "✌️", "🤞", "🤟", "🤘", "🤙", "👈", "👉",
    "👆", "👇", "☝️", "👋", "🤚", "🖐️", "✋", "🖖", "🤝", "💪",
    "🫶", "🙌", "👐", "🤲", "✍️",
    // Hearts & Symbols (30)
    "🧡", "💛", "💚", "💜", "🖤", "🤍", "🤎", "💔", "❤️‍🔥", "💕",
    "💞", "💓", "💗", "💖", "💘", "💝", "💟", "❗", "‼️", "⁉️",
    "❎", "❌", "⭕", "🚫", "⚠️", "🔔", "🔕", "💬", "💭", "🗯️",
    // Celebration (25)
    "🎊", "🎈", "🎁", "🎂", "🍰", "🥂", "🍾", "🍻", "🏆", "🥇",
    "🥈", "🥉", "🏅", "🎖️", "🎗️", "🎫", "🎭", "🎨", "🎬", "🎤",
    "🎧", "🎵", "🎶", "🎸", "🥁",
    // Work & Tech (30)
    "💻", "🖥️", "⌨️", "🖱️", "📱", "☎️", "📧", "📨", "📩", "📝",
    "📋", "📌", "📍", "📎", "🔒", "🔓", "🔑", "🔐", "🛡️", "⚙️",
    "🔧", "🔨", "🛠️", "🧪", "🔬", "📊", "📈", "📉", "🗂️", "📁",
    // Objects (30)
    "💡", "🔦", "🕯️", "📚", "📖", "🔖", "🏷️", "💰", "💳", "💎",
    "⚖️", "⏱️", "⏰", "⏳", "📅", "🗓️", "🗑️", "📦", "📫", "✏️",
    "🖊️", "🔍", "🔎", "🧲", "💣", "🧨", "🪄", "🎯", "🎲", "🧩",
    // Nature (25)
    "🌟", "⭐", "🌙", "☀️", "⛅", "⛈️", "🌈", "❄️", "💧", "🌊",
    "⚡", "🌪️", "🌸", "🌺", "🌻", "🌹", "🌷", "🌱", "🌲", "🍀",
    "🍁", "🍂", "🐾", "🦋", "🐝",
    // Food & Travel (30)
    "☕", "🍵", "🧋", "🍺", "🍷", "🍕", "🍔", "🍟", "🌮", "🍣",
    "🍜", "🍩", "🍪", "🍫", "🍎", "🍓", "🥑", "🍋", "🌶️", "🚗",
    "🚕", "✈️", "🛸", "🚂", "🚢", "🚲", "🏠", "🏢", "🌍", "🗺️",
];

static CATALOG_INDEX: OnceLock<HashMap<&'static str, usize>> = OnceLock::new();

fn catalog_map() -> &'static HashMap<&'static str, usize> {
    CATALOG_INDEX.get_or_init(|| {
        REACTION_EMOJI_CATALOG
            .iter()
            .enumerate()
            .map(|(idx, &emoji)| (emoji, idx))
            .collect()
    })
}

pub fn is_valid_reaction_emoji(emoji: &str) -> bool {
    catalog_map().contains_key(emoji)
}

pub fn reaction_emoji_index(emoji: &str) -> Option<usize> {
    catalog_map().get(emoji).copied()
}

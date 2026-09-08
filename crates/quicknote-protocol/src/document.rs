use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const TARGET_BLOCK_BYTES: usize = 64 * 1024;
const MIN_BLOCK_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextPatch {
    pub from: usize,
    pub to: usize,
    pub insert: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocumentBlock {
    pub hash: String,
    pub text: String,
    pub utf16_len: usize,
    pub byte_len: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocumentManifest {
    pub schema_version: u32,
    pub utf16_len: usize,
    pub byte_len: usize,
    pub blocks: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PatchError {
    InvalidRange,
    OffsetOutOfBounds,
}

impl std::fmt::Display for PatchError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::InvalidRange => "invalid text patch range",
            Self::OffsetOutOfBounds => "text patch offset is out of bounds",
        })
    }
}

impl std::error::Error for PatchError {}

pub fn block_hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

pub fn split_document(text: &str) -> Vec<DocumentBlock> {
    if text.is_empty() {
        return vec![make_block(String::new())];
    }
    let mut blocks = Vec::new();
    let mut start = 0;
    while start < text.len() {
        let remaining = text.len() - start;
        let end = if remaining <= TARGET_BLOCK_BYTES {
            text.len()
        } else {
            split_position(text, start)
        };
        blocks.push(make_block(text[start..end].to_string()));
        start = end;
    }
    blocks
}

pub fn manifest(blocks: &[DocumentBlock]) -> DocumentManifest {
    DocumentManifest {
        schema_version: 1,
        utf16_len: blocks.iter().map(|block| block.utf16_len).sum(),
        byte_len: blocks.iter().map(|block| block.byte_len).sum(),
        blocks: blocks.iter().map(|block| block.hash.clone()).collect(),
    }
}

pub fn join_blocks(blocks: &[DocumentBlock]) -> String {
    let capacity = blocks.iter().map(|block| block.byte_len).sum();
    let mut result = String::with_capacity(capacity);
    for block in blocks {
        result.push_str(&block.text);
    }
    result
}

/// Applies CodeMirror-compatible UTF-16 patches while retaining every block
/// outside the touched ranges byte-for-byte and hash-for-hash.
pub fn apply_patches(
    blocks: &mut Vec<DocumentBlock>,
    patches: &[TextPatch],
) -> Result<(), PatchError> {
    let mut ordered = patches.to_vec();
    ordered.sort_by_key(|patch| std::cmp::Reverse(patch.from));
    for patch in ordered {
        if patch.from > patch.to {
            return Err(PatchError::InvalidRange);
        }
        let (start_index, start_offset) = locate(blocks, patch.from, false)?;
        let (end_index, end_offset) = locate(blocks, patch.to, true)?;
        let prefix = utf16_prefix(&blocks[start_index].text, start_offset)?;
        let suffix = utf16_suffix(&blocks[end_index].text, end_offset)?;
        let mut replacement =
            String::with_capacity(prefix.len() + patch.insert.len() + suffix.len());
        replacement.push_str(prefix);
        replacement.push_str(&patch.insert);
        replacement.push_str(suffix);
        let replacement_blocks = split_document(&replacement);
        blocks.splice(start_index..=end_index, replacement_blocks);
    }
    compact_small_neighbors(blocks);
    Ok(())
}

fn make_block(text: String) -> DocumentBlock {
    DocumentBlock {
        hash: block_hash(&text),
        utf16_len: text.encode_utf16().count(),
        byte_len: text.len(),
        text,
    }
}

fn split_position(text: &str, start: usize) -> usize {
    let target = previous_char_boundary(text, (start + TARGET_BLOCK_BYTES).min(text.len()));
    let minimum = previous_char_boundary(text, start + MIN_BLOCK_BYTES);
    if let Some(relative) = text[minimum..target].rfind('\n') {
        return minimum + relative + 1;
    }
    target
}

fn previous_char_boundary(text: &str, mut position: usize) -> usize {
    while position > 0 && !text.is_char_boundary(position) {
        position -= 1;
    }
    position
}

fn locate(
    blocks: &[DocumentBlock],
    offset: usize,
    prefer_previous_boundary: bool,
) -> Result<(usize, usize), PatchError> {
    let mut cursor = 0;
    for (index, block) in blocks.iter().enumerate() {
        let end = cursor + block.utf16_len;
        if offset < end
            || (offset == end && (prefer_previous_boundary || index + 1 == blocks.len()))
        {
            return Ok((index, offset - cursor));
        }
        cursor = end;
    }
    Err(PatchError::OffsetOutOfBounds)
}

fn utf16_prefix(text: &str, units: usize) -> Result<&str, PatchError> {
    let byte = utf16_to_byte(text, units)?;
    Ok(&text[..byte])
}

fn utf16_suffix(text: &str, units: usize) -> Result<&str, PatchError> {
    let byte = utf16_to_byte(text, units)?;
    Ok(&text[byte..])
}

fn utf16_to_byte(text: &str, offset: usize) -> Result<usize, PatchError> {
    if offset == 0 {
        return Ok(0);
    }
    let mut units = 0;
    for (byte, character) in text.char_indices() {
        if units == offset {
            return Ok(byte);
        }
        units += character.len_utf16();
        if units > offset {
            return Err(PatchError::OffsetOutOfBounds);
        }
    }
    if units == offset {
        Ok(text.len())
    } else {
        Err(PatchError::OffsetOutOfBounds)
    }
}

fn compact_small_neighbors(blocks: &mut Vec<DocumentBlock>) {
    let mut index = 0;
    while index + 1 < blocks.len() {
        if blocks[index].byte_len + blocks[index + 1].byte_len <= TARGET_BLOCK_BYTES {
            let mut joined =
                String::with_capacity(blocks[index].byte_len + blocks[index + 1].byte_len);
            joined.push_str(&blocks[index].text);
            joined.push_str(&blocks[index + 1].text);
            blocks.splice(index..=index + 1, [make_block(joined)]);
        } else {
            index += 1;
        }
    }
    if blocks.is_empty() {
        blocks.push(make_block(String::new()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_on_utf8_boundaries_and_round_trips() {
        let text = format!("{}\n{}", "中文🙂".repeat(20_000), "tail".repeat(20_000));
        let blocks = split_document(&text);
        assert!(blocks.len() > 1);
        assert_eq!(join_blocks(&blocks), text);
        assert_eq!(manifest(&blocks).byte_len, text.len());
    }

    #[test]
    fn applies_unicode_patches_without_rewriting_unaffected_blocks() {
        let text = format!("{}{}{}", "a".repeat(70_000), "中文🙂", "b".repeat(70_000));
        let mut blocks = split_document(&text);
        let first_hash = blocks.first().unwrap().hash.clone();
        let offset = "a".repeat(70_000).encode_utf16().count();
        apply_patches(
            &mut blocks,
            &[TextPatch {
                from: offset,
                to: offset + 4,
                insert: "替换".into(),
            }],
        )
        .unwrap();
        assert_eq!(
            join_blocks(&blocks),
            format!("{}替换{}", "a".repeat(70_000), "b".repeat(70_000))
        );
        assert_eq!(blocks.first().unwrap().hash, first_hash);
    }

    #[test]
    fn descending_patches_match_javascript_change_coordinates() {
        let mut blocks = split_document("abc中文def");
        apply_patches(
            &mut blocks,
            &[
                TextPatch {
                    from: 0,
                    to: 1,
                    insert: "A".into(),
                },
                TextPatch {
                    from: 7,
                    to: 8,
                    insert: "D".into(),
                },
            ],
        )
        .unwrap();
        assert_eq!(join_blocks(&blocks), "Abc中文deD");
    }
}

-- The voice a member picked for Bud's replies. A custom style keeps its own words.
ALTER TABLE {{schema}}.tf_bud_state
  ADD COLUMN output_style text NOT NULL DEFAULT 'plain'
    CHECK (output_style IN ('plain', 'warm', 'cool', 'gen-z', 'asd-ste100', 'custom')),
  ADD COLUMN output_style_custom text
    CHECK (output_style_custom IS NULL OR char_length(output_style_custom) BETWEEN 1 AND 1000),
  ADD CONSTRAINT tf_bud_state_custom_style CHECK (output_style <> 'custom' OR output_style_custom IS NOT NULL);

; Rust declarative query for mousepeek
(struct_item
  name: (type_identifier) @def.name) @def.struct

(enum_item
  name: (type_identifier) @def.name) @def.enum

(trait_item
  name: (type_identifier) @def.name) @def.trait

(type_item
  name: (type_identifier) @def.name) @def.type

(impl_item
  trait: (_) @def.impl_trait
  type: (_) @def.name) @def.impl

(function_item
  name: (identifier) @def.name) @def.func

(function_signature_item
  name: (identifier) @def.name) @def.method_decl

(call_expression
  function: (_) @call.target) @call

(use_declaration) @import

(macro_definition) @uncertain.macro_def
(macro_invocation) @uncertain.macro_call
(ERROR) @uncertain.error

(line_comment) @skip.comment
(block_comment) @skip.comment
(string_literal) @skip.string
(raw_string_literal) @skip.string

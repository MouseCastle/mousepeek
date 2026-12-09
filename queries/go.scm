; Go declarative query for mousepeek
(type_spec
  name: (type_identifier) @def.name) @def.type

(function_declaration
  name: (identifier) @def.name) @def.func

(method_declaration
  name: (field_identifier) @def.name) @def.method

(call_expression
  function: (_) @call.target) @call

(import_declaration) @import

(ERROR) @uncertain.error

(comment) @skip.comment
(interpreted_string_literal) @skip.string
(raw_string_literal) @skip.string

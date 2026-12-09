; Kotlin declarative query for mousepeek
(class_declaration
  (type_identifier) @def.name) @def.class

(object_declaration
  (type_identifier) @def.name) @def.class

(function_declaration
  (simple_identifier) @def.name) @def.func

(call_expression
  (_) @call.target) @call

(import_header) @import

(ERROR) @uncertain.error

(line_comment) @skip.comment
(multiline_comment) @skip.comment
(string_literal) @skip.string

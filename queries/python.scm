; Python declarative query for mousepeek
(class_definition
  name: (identifier) @def.name) @def.class

(function_definition
  name: (identifier) @def.name) @def.func

(call
  function: (_) @call.target) @call

(import_statement) @import
(import_from_statement) @import

(ERROR) @uncertain.error

(comment) @skip.comment
(string) @skip.string

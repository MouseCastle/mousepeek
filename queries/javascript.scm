; JavaScript declarative query for mousepeek
(class_declaration
  name: (identifier) @def.name) @def.class

(function_declaration
  name: (identifier) @def.name) @def.func

(generator_function_declaration
  name: (identifier) @def.name) @def.func

(method_definition
  name: [(property_identifier) (private_property_identifier)] @def.name) @def.method

(lexical_declaration
  (variable_declarator
    name: (identifier) @def.name
    value: [(arrow_function) (function_expression)])) @def.arrow

(call_expression
  function: (_) @call.target) @call

(import_statement) @import

(ERROR) @uncertain.error

(comment) @skip.comment
(string) @skip.string
(template_string) @skip.string

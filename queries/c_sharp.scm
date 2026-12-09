; C# declarative query for mousepeek
(class_declaration
  name: (identifier) @def.name) @def.class

(struct_declaration
  name: (identifier) @def.name) @def.struct

(interface_declaration
  name: (identifier) @def.name) @def.interface

(enum_declaration
  name: (identifier) @def.name) @def.enum

(record_declaration
  name: (identifier) @def.name) @def.class

(method_declaration
  name: (identifier) @def.name) @def.method

(constructor_declaration
  name: (identifier) @def.name) @def.method

(invocation_expression
  function: (_) @call.target) @call

(using_directive) @import

(ERROR) @uncertain.error

(comment) @skip.comment
(string_literal) @skip.string
(verbatim_string_literal) @skip.string

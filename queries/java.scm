; Java declarative query for mousepeek
(class_declaration
  name: (identifier) @def.name) @def.class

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

(method_invocation
  name: (identifier) @call.target) @call

(import_declaration) @import

(ERROR) @uncertain.error

(line_comment) @skip.comment
(block_comment) @skip.comment
(string_literal) @skip.string

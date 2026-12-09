; TypeScript declarative query for mousepeek
(class_declaration
  name: (type_identifier) @def.name) @def.class

(abstract_class_declaration
  name: (type_identifier) @def.name) @def.class

(interface_declaration
  name: (type_identifier) @def.name) @def.interface

(type_alias_declaration
  name: (type_identifier) @def.name) @def.type

(enum_declaration
  name: (identifier) @def.name) @def.enum

(function_declaration
  name: (identifier) @def.name) @def.func

(method_definition
  name: [(property_identifier) (private_property_identifier)] @def.name) @def.method

(method_signature
  name: [(property_identifier) (private_property_identifier)] @def.name) @def.method_decl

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

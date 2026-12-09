; C++ declarative query for mousepeek
(class_specifier
  name: [(type_identifier) (template_type) (qualified_identifier)] @def.name
  body: (field_declaration_list)) @def.class

(struct_specifier
  name: [(type_identifier) (template_type) (qualified_identifier)] @def.name
  body: (field_declaration_list)) @def.struct

(enum_specifier
  name: [(type_identifier) (qualified_identifier)] @def.name
  body: (enumerator_list)) @def.enum

(union_specifier
  name: [(type_identifier) (qualified_identifier)] @def.name
  body: (field_declaration_list)) @def.struct

(function_definition
  declarator: (_) @def.decl) @def.func

(field_declaration
  declarator: (function_declarator) @def.decl) @def.method_decl

(declaration
  declarator: (function_declarator) @def.decl) @def.decl_fn

(call_expression
  function: (_) @call.target) @call

(preproc_include
  path: (_) @import.path) @import

(preproc_function_def) @uncertain.macro_def
(preproc_call) @uncertain.macro_call
(ERROR) @uncertain.error

(comment) @skip.comment
(string_literal) @skip.string
(raw_string_literal) @skip.string

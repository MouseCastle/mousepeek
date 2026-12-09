namespace demo {

MY_EXPORTS void write(Storage& fs, const char* name, int value);
MY_EXPORTS_W size_t getConfigParam(const char* name, size_t fallback = 0);

static inline void read(const Node& node, int& value) {
    value = node.asInt();
}

} // namespace demo

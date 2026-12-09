namespace demo {

class MY_EXPORTS_W BaseAlgo {
public:
    MY_WRAP virtual void write(Storage& s) const { (void)s; }

    /** @brief Example usage inside multi-line Doxygen comment
    @code
    Storage fsRead("example.xml");
    @endcode
    Should never create a phantom fsRead method!
    */
    template<typename T> static Ptr<T> load(const String& filename, const String& objname = String()) {
        Storage s(filename);
        return Ptr<T>();
    }
};

class MY_EXPORTS_W FastDetector final : public BaseAlgo {
public:
    MY_WRAP virtual void read(const Node& fn) MY_OVERRIDE;
    MY_WRAP virtual void write(Storage& fs) const MY_OVERRIDE;
};

class ImplDetector MY_FINAL : public FastDetector {
public:
    void read(const Node& fn) MY_OVERRIDE { (void)fn; }
    void write(Storage& fs) const MY_OVERRIDE { (void)fs; }
};

} // namespace demo

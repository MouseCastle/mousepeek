#include "cpp_template_and_macros.hpp"

namespace demo {

template<typename T>
void Cache<T>::evict(int key) {
    if (key < 0) return;
    store_.erase(key);
}

MY_DECLARE_PLUGIN(FastPlugin)

} // namespace demo

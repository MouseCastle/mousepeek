use std::fmt::Debug;

pub struct Engine<T> {
    state: T,
}

impl<T: Clone> Engine<T>
where
    T: Debug,
{
    pub fn run(&self) -> T {
        println!("{:?}", self.state);
        self.state.clone()
    }
}

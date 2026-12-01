use crate::utility::Helper;
use serde::Serialize;

pub trait Work {}
pub struct Child;

impl Work for Child {}

mod utility;

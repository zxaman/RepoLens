import os
from .helpers import helper

class Child(Base):
    def run(self):
        return helper(os.name)

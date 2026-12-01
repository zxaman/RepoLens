package example

import (
    "fmt"
    "example.com/repolens/util"
)

type Worker interface {}
type Child struct{}

func (Child) Run() { fmt.Println(util.Name) }

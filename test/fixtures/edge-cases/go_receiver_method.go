package server

import "fmt"

type Server struct {
	addr string
}

func (s *Server) Handle(req string) string {
	return fmt.Sprintf("%s:%s", s.addr, req)
}
